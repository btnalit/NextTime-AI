// Unit tests for scripts/pr-gate.mjs's checks, on fixtures (the command itself reads GitHub).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { LOOP_STATE, REPO_ROOT } from './guards/loop-ledger.mjs';
import { REVIEW_MAP, route } from './review-route.mjs';
import { GATE_SOURCES, RELEASE_AUDITS, baseMergeTester, baseSide, bringsOnly, changedBy, checkProblems, compareCommits, counted, filesOf, filesOfSeat, freezeProblems, gateSourceCheck, isRecordPull, isVersionOnly, latestVerdicts, mergeChecks, once, only, onlyAddsChecks, outsideSeat, RELEASE_STATUS, releaseChecks, render, statusOf, trustedBodies, unlessMissing, unreadVerdicts, verdictCovers } from './pr-gate.mjs';

const HEAD = 'abcdef1234567890abcdef1234567890abcdef12';
const MAP = {
  schema: 1,
  seats: { kernel: '内核', credentials: '凭据', ux: 'UX' },
  stewardOnly: ['docs/STATUS.md'],
  labelSeats: { 'ratchet-raise': ['kernel'] },
  rules: [
    { name: 'redaction', risk: 'R3', seats: ['credentials', 'kernel'], paths: ['packages/kernel/src/redaction/**'] },
    { name: 'kernel', risk: 'R1', seats: ['kernel'], paths: ['packages/kernel/**'] },
    { name: 'web', risk: 'R1', seats: ['ux'], paths: ['packages/web/**'] },
    { name: 'docs', risk: 'R0', seats: [], paths: ['docs/**'] },
  ],
  default: { name: 'other', risk: 'R1', seats: ['kernel'] },
};
const run = (name, conclusion = 'success', status = 'completed') => ({ name, status, conclusion });
const GREEN = [run('guards'), run('quality'), run('test'), run('redaction'), run('changes'), run('changes')];
const line = (seat, head = HEAD.slice(0, 8), v = 'pass') => `review text\n<!-- review-verdict seat=${seat} head=${head} verdict=${v} -->`;
// A verdict as main() hands it over (trustedBodies): the owner's unless said otherwise.
const verdict = (seat, head, v, association = 'OWNER') => ({ body: line(seat, head, v), association });
const pr = (over = {}) => ({
  state: 'open',
  merged: false,
  draft: false,
  title: 'fix(kernel): x',
  body: '## 合入后由合并线程写入的状态\n- …',
  head: { sha: HEAD, ref: 'claude/x' },
  base: { ref: 'main' },
  author_association: 'OWNER',
  ...over,
});
const NOON = Date.parse('2026-12-26T12:00:00Z');
const merge = (over = {}) =>
  mergeChecks({
    pr: pr(),
    runs: GREEN,
    behindBy: 0,
    files: ['packages/kernel/src/a.ts'],
    commits: [{ sha: HEAD, parents: ['p0'] }],
    isBaseMerge: (c) => c.parents.length === 2 && c.parents[1].startsWith('main'),
    baseSide: ({ parents: [, to] }) => ({ files: ['docs/of-main.md'], from: 'fork', to }),
    comments: [verdict('kernel')],
    map: MAP,
    steward: false,
    records: { commits: [], now: NOON, max: 2 },
    ...over,
  });
const RECORD = 'docs(status): record the merges';
const failed = (checks) => checks.filter((c) => !c.ok).map((c) => c.name);

test('latestVerdicts: the last line of each seat wins', () => {
  const v = latestVerdicts([line('kernel', 'aaaaaaa', 'block'), 'no marker here', verdict('kernel', 'bbbbbbb'), line('ux', 'ccccccc'), null]);
  assert.deepEqual([...v], [
    ['kernel', { head: 'bbbbbbb', verdict: 'pass' }],
    ['ux', { head: 'ccccccc', verdict: 'pass' }],
  ]);
});

test('latestVerdicts: a line may say what it was judged against, and the entry when it was posted', () => {
  const ref = (token) => `<!-- review-verdict seat=ux head=abcdef1 verdict=pass ref=${token} -->`;
  const at = '2026-12-27T00:00:00Z';
  const only = (entry) => latestVerdicts([entry]).get('ux');
  assert.deepEqual(only(ref('design-round-4')), { head: 'abcdef1', verdict: 'pass', ref: 'design-round-4' });
  assert.deepEqual(only({ at, body: ref('a_b.1'), association: 'OWNER' }), { head: 'abcdef1', verdict: 'pass', ref: 'a_b.1', at });
  assert.equal(only('<!-- review-verdict seat=ux head=abcdef1 verdict=pass ref=dod-->').ref, 'dod');
  // The old format still parses, and says nothing about either.
  assert.deepEqual(only({ body: line('ux', 'abcdef1') }), { head: 'abcdef1', verdict: 'pass' });
  // The latest line stands whole: a `ref` is not carried over from the line it replaces.
  assert.equal(latestVerdicts([ref('dod'), line('ux')]).get('ux').ref, undefined);
  // main() reads the entries through trustedBodies, which keeps the time.
  assert.equal(latestVerdicts(trustedBodies([{ at, body: ref('dod'), association: 'OWNER' }])).get('ux').at, at);
});

test('trustedBodies: only the owner, members and collaborators can write a verdict', () => {
  const pass = (seat) => `<!-- review-verdict seat=${seat} head=${HEAD} verdict=pass -->`;
  const block = (seat) => `<!-- review-verdict seat=${seat} head=${HEAD} verdict=block -->`;
  const bodies = trustedBodies([
    { at: '2026-11-27T03:00:00Z', body: pass('credentials'), association: 'NONE' }, // a passer-by, last
    { at: '2026-11-27T01:00:00Z', body: block('credentials'), association: 'OWNER' },
    { at: '2026-11-27T02:00:00Z', body: pass('kernel'), association: 'CONTRIBUTOR' },
    { at: '2026-11-27T02:30:00Z', body: pass('ux'), association: 'COLLABORATOR' },
    { at: '2026-11-27T02:40:00Z', body: pass('docs') }, // no association given
  ]);
  const verdicts = latestVerdicts(bodies);
  assert.equal(verdicts.get('credentials').verdict, 'block'); // the outsider's pass does not replace it
  assert.equal(verdicts.has('kernel'), false);
  assert.equal(verdicts.has('docs'), false);
  assert.equal(verdicts.get('ux').verdict, 'pass');
  // In time order whatever the order of the two lists.
  const later = trustedBodies([
    { at: '2026-11-27T05:00:00Z', body: pass('kernel'), association: 'OWNER' },
    { at: '2026-11-27T04:00:00Z', body: block('kernel'), association: 'MEMBER' },
  ]);
  assert.equal(latestVerdicts(later).get('kernel').verdict, 'pass');
});

test('counted: only a line the owner wrote counts', () => {
  assert.equal(counted({ association: 'OWNER' }), true);
  for (const association of ['MEMBER', 'COLLABORATOR', undefined]) assert.equal(counted({ association }), false);
  assert.equal(counted('a bare body: writer unknown'), false);
  assert.equal(counted(null), false);
});

test('mergeChecks: nobody but the owner passes a seat, not even ux on their own pull request', () => {
  const runs = [...GREEN, run('web-e2e')];
  const theirs = pr({ author_association: 'COLLABORATOR' });
  const reviews = (over) => merge({ runs, ...over }).find((c) => c.name === 'reviews');
  const web = { files: ['packages/web/src/a.tsx'] };
  for (const pull of [theirs, pr()]) {
    const own = reviews({ ...web, pr: pull, comments: [verdict('ux', undefined, 'pass', 'COLLABORATOR')] });
    assert.equal(own.ok, false);
    assert.match(own.detail, /ux: no verdict by the repository owner — a line somebody else wrote does not count/);
  }
  // A seat nobody wrote a line for says so, and says nothing about whose line would count.
  assert.match(reviews({ ...web, pr: theirs, comments: [] }).detail, /^ux: no verdict$/);
  // The owner's lines pass somebody else's pull request, and a later block that is not the owner's does not replace them.
  const files = ['packages/kernel/src/redaction/a.ts'];
  const owner = [verdict('credentials'), verdict('kernel'), verdict('kernel', undefined, 'block', 'COLLABORATOR')];
  assert.deepEqual(failed(merge({ runs, pr: theirs, files, comments: owner })), []);
  assert.deepEqual(failed(merge({ runs, pr: theirs, files, comments: owner.slice(1) })), ['reviews']);
});

test('mergeChecks: a verdict line nobody can read is not passed over', () => {
  const own = (body) => ({ body, association: 'OWNER' });
  const reviews = (...comments) => merge({ comments }).find((c) => c.name === 'reviews');
  // Two refs in one line: the block was dropped and the pass before it went on counting.
  const block = own(`看过了，这里要改。\n<!-- review-verdict seat=kernel head=${HEAD} verdict=block ref=a.p1,a.p2 -->`);
  const bad = reviews(verdict('kernel'), block);
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /^kernel: its last verdict line cannot be read, so it does not count: <!-- review-verdict seat=kernel .*ref=a\.p1,a\.p2/);
  // A later line of the seat that can be read settles it, in the same comment too.
  assert.equal(reviews(block, verdict('kernel')).ok, true);
  assert.equal(reviews(own(`${block.body}\n${line('kernel', HEAD)}`)).ok, true);
  assert.equal(reviews(own(`${line('kernel', HEAD)}\n${block.body}`)).ok, false);
  for (const text of [
    '<!-- review-verdict seat=kernel head=xyz verdict=block -->',
    '<!-- review-verdict seat=kernel head=aaaaaaa verdict=blocked -->',
    '<!-- review-verdict head=aaaaaaa seat=kernel verdict=block -->',
    '<!-- review-verdict: seat=kernel head=aaaaaaa verdict=block -->',
    '<!-- review-verdict seat = kernel head=aaaaaaa verdict=block -->',
    '<!-- review-verdict seat="kernel" head=aaaaaaa verdict=block -->',
    '<!-- Review-Verdict Seat=Kernel head=aaaaaaa verdict=block -->',
    '<!--\nreview_verdict seat: kernel\nverdict: block\n-->',
    '<!-- review-verdict seat=kernel head=aaaaaaa verdict=block',
  ]) {
    const bad = reviews(verdict('kernel'), own(text));
    assert.match(bad.detail, /^kernel: its last verdict line cannot be read/, text);
    assert.equal(reviews(own(text), verdict('kernel')).ok, true, text);
    assert.equal(reviews(own(`${text}\n${line('kernel', HEAD)}`)).ok, true, text); // an open one ends where the next starts
  }
  // No seat to hold it to: no later verdict settles it, only the comment itself.
  assert.match(reviews(own('<!-- review-verdict kernel block -->'), verdict('kernel')).detail, /^a verdict line that names no seat: <!-- review-verdict kernel block --> — correct the comment/);
  // Code quotes the form; it does not reach over a blank line to a line written wrong.
  const form = '<!-- review-verdict seat=<席位> head=<sha> verdict=pass|block -->';
  for (const quoted of [`写成 \`${form}\` 这样`, `写成 \`\` ${form} \`\``, `格式：\n\n\`\`\`html\n${form}\n\n${form}\n\`\`\`\n`, `~~~\n${form}\n~~~`]) {
    assert.equal(reviews(verdict('kernel'), own(quoted)).ok, true, quoted);
    assert.equal(reviews(verdict('kernel'), own(`${quoted}\n${block.body}`)).ok, false, quoted);
  }
  assert.equal(reviews(verdict('kernel'), own(`多一个 \` 号\n\n${block.body}\n\n还有一个 \` 号`)).ok, false);
  assert.equal(reviews(verdict('kernel'), own(`多一个 \` 号\n${block.body.split('\n')[1]}\n还有一个 \` 号`)).ok, false);
  assert.equal(reviews(verdict('kernel'), own(form)).ok, false);
  // A verdict that can be read counts in code too, as latestVerdicts reads it.
  assert.equal(reviews(block, own(`\`${line('kernel', HEAD).split('\n')[1]}\``)).ok, true);
  // A seat this pull request does not need, talk about verdicts, a seat's own note, and a line of somebody who does not speak for the seat.
  const talk = ['review-verdict seat=kernel verdict=block', '凡是 `<!--` 开头、含 `review-verdict seat=kernel` 的', '<!-- review-note topic=review-verdict-unread seat=kernel -->'];
  for (const entry of [own('<!-- review-verdict seat=ux 写坏了 -->'), ...talk.map(own), { ...block, association: 'COLLABORATOR' }, verdict('kernal', HEAD, 'block', 'COLLABORATOR')]) {
    assert.equal(reviews(verdict('kernel'), entry).ok, true, entry.body);
  }
  // A seat that does not exist: the line can be read, and it was dropped all the same.
  assert.match(reviews(verdict('kernel'), verdict('kernal', HEAD, 'block')).detail, /^kernal: a verdict \(block\) for a seat that docs\/state\/review-map\.json does not have/);
  assert.equal(reviews(verdict('kernel'), own('<!-- review-verdict seat=kernal verdict=block -->')).ok, false);
  assert.deepEqual([...unreadVerdicts([null, 'no marker', line('kernel', HEAD)])], []);
});

test('bringsOnly: a merge may change only the files its second parent brought', () => {
  assert.equal(bringsOnly(['a.ts', 'b.ts'], ['a.ts', 'b.ts', 'c.ts']), true);
  assert.equal(bringsOnly([], ['a.ts']), true);
  assert.equal(bringsOnly(['a.ts', 'mine.ts'], ['a.ts']), false); // an edit slipped into the merge
  // A list that nobody has whole is not trusted, on either side.
  assert.equal(bringsOnly(undefined, ['a.ts']), false);
  assert.equal(bringsOnly([], undefined), false);
});

test('verdictCovers: the head itself, or only merges of main after it', () => {
  const isBaseMerge = (c) => c.parents.length === 2 && c.parents[1].startsWith('main');
  const commits = [
    { sha: 'aaaaaaa1', parents: ['p0'] },
    { sha: 'bbbbbbb2', parents: ['aaaaaaa1'] },
    { sha: 'ccccccc3', parents: ['bbbbbbb2', 'main1'] },
  ];
  assert.equal(verdictCovers('bbbbbbb', commits, isBaseMerge), true); // then a merge of main only
  assert.equal(verdictCovers('ccccccc', commits, isBaseMerge), true);
  assert.equal(verdictCovers('aaaaaaa', commits, isBaseMerge), false); // bbbbbbb2 is a later change
  assert.equal(verdictCovers('ddddddd', commits, isBaseMerge), false); // not a commit of this pull request
  // A merge of some other branch is a change like any other.
  const other = [...commits.slice(0, 2), { sha: 'ccccccc3', parents: ['bbbbbbb2', 'feature1'] }];
  assert.equal(verdictCovers('bbbbbbb', other, isBaseMerge), false);
});

test('verdictCovers: a later commit that is outside the seat leaves its pass standing', () => {
  const isBaseMerge = (c) => c.parents.length === 2 && c.parents[1].startsWith('main');
  const commits = [
    { sha: 'aaaaaaa1', parents: ['p0'] },
    { sha: 'bbbbbbb2', parents: ['aaaaaaa1'] },
    { sha: 'ccccccc3', parents: ['bbbbbbb2', 'main1'] },
    { sha: 'ddddddd4', parents: ['ccccccc3'] },
  ];
  const outside = (...shas) => (c) => shas.includes(c.sha);
  assert.equal(verdictCovers('aaaaaaa', commits, isBaseMerge, outside('bbbbbbb2', 'ddddddd4')), true);
  // One commit that is the seat's own is enough to ask again, wherever it comes.
  assert.equal(verdictCovers('aaaaaaa', commits, isBaseMerge, outside('bbbbbbb2')), false);
  assert.equal(verdictCovers('aaaaaaa', commits, isBaseMerge, outside('ddddddd4')), false);
  // Nobody said what is outside: as before, every plain commit asks.
  assert.equal(verdictCovers('ccccccc', commits, isBaseMerge), false);
});

test('filesOfSeat: the files whose own rule names the seat', () => {
  const changed = ['packages/kernel/src/redaction/a.ts', 'packages/kernel/src/a.ts', 'packages/web/src/a.tsx', 'docs/x.md', 'tool.sh'];
  assert.deepEqual(filesOfSeat(MAP, 'credentials', changed), ['packages/kernel/src/redaction/a.ts']);
  assert.deepEqual(filesOfSeat(MAP, 'kernel', changed).sort(), ['packages/kernel/src/a.ts', 'packages/kernel/src/redaction/a.ts', 'tool.sh']); // the default rule is the kernel's
  assert.deepEqual(filesOfSeat(MAP, 'ux', changed), ['packages/web/src/a.tsx']);
  assert.deepEqual(filesOfSeat(MAP, 'ux', ['docs/x.md']), []);
});

test('outsideSeat: a plain commit none of whose files routes to the seat', () => {
  const lists = { docs: ['docs/x.md'], web: ['packages/web/src/a.tsx', 'docs/x.md'], kernel: ['docs/x.md', 'packages/kernel/src/a.ts'], empty: [], cut: undefined };
  const changedBy = (c) => lists[c.sha];
  const plain = (sha) => ({ sha, parents: ['p'] });
  const kernel = outsideSeat({ seat: 'kernel', map: MAP, changedBy });
  assert.equal(kernel(plain('docs')), true);
  assert.equal(kernel(plain('web')), true); // the ux seat's, which has to pass it
  assert.equal(kernel(plain('kernel')), false);
  assert.equal(outsideSeat({ seat: 'ux', map: MAP, changedBy })(plain('web')), false);
  // A list nobody has whole says nothing; a merge is never outside, whatever its files.
  assert.equal(kernel(plain('cut')), false);
  assert.equal(kernel({ sha: 'docs', parents: ['p', 'q'] }), false);
  assert.equal(kernel({ sha: 'docs', parents: ['p', 'q', 'r'] }), false);
  // A seat a label asks for looks at every head: its reason is not a file.
  assert.equal(outsideSeat({ seat: 'kernel', map: MAP, changedBy, always: ['kernel'] })(plain('docs')), false);
  assert.equal(outsideSeat({ seat: 'ux', map: MAP, changedBy, always: ['kernel'] })(plain('docs')), true);
});

test('changedBy: what a plain commit changed, with the name a file was renamed from', () => {
  const asked = [];
  const compare = (a, b) => {
    asked.push(`${a}...${b}`);
    return { merge_base_commit: { sha: a }, files: [{ filename: 'docs/new.md', previous_filename: 'packages/kernel/src/old.ts' }, { filename: 'docs/x.md' }] };
  };
  assert.deepEqual(changedBy(compare, { sha: 'c1', parents: ['p0'] }), ['docs/new.md', 'docs/x.md', 'packages/kernel/src/old.ts']);
  assert.deepEqual(asked, ['p0...c1']);
  // The file moved out of the kernel: the old name is still the kernel seat's.
  const moved = outsideSeat({ seat: 'kernel', map: MAP, changedBy: (c) => changedBy(compare, c) });
  assert.equal(moved({ sha: 'c1', parents: ['p0'] }), false);
  // An answer of the compare API without its list is not a commit that changed nothing: the seat is asked.
  assert.equal(changedBy(() => ({}), { sha: 'c1', parents: ['p0'] }), undefined);
  assert.equal(outsideSeat({ seat: 'kernel', map: MAP, changedBy: (c) => changedBy(() => ({}), c) })({ sha: 'c1', parents: ['p0'] }), false);
  // A list at the compare API's cap that git cannot complete is not known (filesOf).
  const many = () => ({ merge_base_commit: { sha: 'p0' }, files: Array.from({ length: 300 }, (_, i) => ({ filename: `docs/${i}.md` })) });
  assert.equal(changedBy(many, { sha: 'c1', parents: ['p0'] }, () => undefined), undefined);
  assert.deepEqual(changedBy(many, { sha: 'c1', parents: ['p0'] }, () => 'docs/a.md\0docs/b.md\0'), ['docs/a.md', 'docs/b.md']);
});

test('mergeChecks: a seat is not asked again about a commit that changed none of its files', () => {
  const REDACTION = 'packages/kernel/src/redaction/a.ts'; // R3, credentials and kernel
  const KERNEL = 'packages/kernel/src/a.ts'; // R1, kernel
  const commits = [{ sha: '1111111aaaa', parents: ['p0'] }, { sha: '2222222bbbb', parents: ['1111111aaaa'] }, { sha: HEAD, parents: ['2222222bbbb', 'main1'] }];
  const reviews = ({ later, files = [REDACTION, KERNEL, ...later], comments = [verdict('credentials', '1111111'), verdict('kernel', '1111111')], ...over }) =>
    merge({ files, commits, comments, changedBy: (c) => ({ '2222222bbbb': later })[c.sha], ...over }).find((c) => c.name === 'reviews');

  // The fix after both passes touched only the kernel's file: credentials is not asked, kernel is, and is told where to look.
  const fix = reviews({ later: [KERNEL] });
  assert.equal(fix.ok, false);
  assert.equal(fix.detail, `kernel: passed 1111111, but the head ${HEAD.slice(0, 8)} has later changes to ${KERNEL}`);
  const again = reviews({ later: [KERNEL], comments: [verdict('credentials', '1111111'), verdict('kernel', '2222222')] });
  assert.equal(again.ok, true);
  // The gate's output is the record of a pass that was carried over.
  assert.equal(again.detail, "R3: kernel, credentials; credentials's pass of 1111111 stands: 1 later commit(s) change no file it answers for");
  // A file both seats answer for asks both.
  assert.match(reviews({ later: [REDACTION] }).detail, /^kernel: passed 1111111.*; credentials: passed 1111111/);
  // Docs route to no seat: both passes stand.
  assert.equal(reviews({ later: ['docs/x.md'] }).ok, true);
  // A commit that brings in another seat's file: that seat has no verdict yet, the others are not asked again.
  const web = reviews({ later: ['packages/web/src/a.tsx'], runs: [...GREEN, run('web-e2e')] });
  assert.equal(web.detail, 'ux: no verdict');
  // What the commit changed is not known: nothing is carried over.
  assert.match(reviews({ later: undefined, files: [REDACTION, KERNEL] }).detail, /^kernel: passed 1111111, but the head abcdef12 has later changes; credentials: passed 1111111, but the head abcdef12 has later changes$/);
  // A block is not a pass to carry over.
  assert.equal(reviews({ later: ['docs/x.md'], comments: [verdict('credentials', '1111111', 'block'), verdict('kernel', '1111111')] }).detail, 'credentials: block');
  // A seat that a label asks for looks at every head, whatever the files.
  const labelled = reviews({ later: ['docs/x.md'], files: ['docs/x.md', 'docs/y.md'], comments: [verdict('kernel', '1111111')], labels: ['ratchet-raise'] });
  assert.equal(labelled.detail, `kernel: passed 1111111, but the head ${HEAD.slice(0, 8)} has later changes`);
});

test('mergeChecks: main merged in after a carried-over pass is still looked at for the seat\'s R3 files', () => {
  const REDACTION = 'packages/kernel/src/redaction/a.ts';
  const commits = [{ sha: '1111111aaaa', parents: ['p0'] }, { sha: '2222222bbbb', parents: ['1111111aaaa'] }, { sha: HEAD, parents: ['2222222bbbb', 'main1'] }];
  const reviews = (brought) =>
    merge({
      files: [REDACTION, 'docs/x.md'],
      commits,
      changedBy: () => ['docs/x.md'],
      // Asked of the merge only: a plain commit has no second parent to compare with.
      baseSide: ({ parents }) => (assert.equal(parents.length, 2), { files: brought, from: 'fork', to: parents[1] }),
      comments: [verdict('credentials', '1111111'), verdict('kernel', '1111111')],
    }).find((c) => c.name === 'reviews');
  assert.equal(reviews(['docs/of-main.md']).ok, true);
  assert.match(reviews([REDACTION]).detail, /^kernel: main changed .* after your pass/);
});

test('checkProblems: required checks must have run; nothing failed or still running', () => {
  assert.deepEqual(checkProblems(GREEN, ['guards', 'quality', 'test']), []);
  // A docs-only change skips quality and test: skipped is green unless the name must succeed.
  const docsOnly = [run('guards'), run('quality', 'skipped'), run('test', 'skipped')];
  assert.deepEqual(checkProblems(docsOnly, ['guards', 'quality', 'test']), []);
  assert.deepEqual(checkProblems(docsOnly, ['guards', 'quality', 'test'], ['quality']), ['quality is skipped']);
  assert.deepEqual(checkProblems([run('guards')], ['guards', 'quality']), ['quality has not run']);
  // The redaction acceptance (ci.yml `redaction`) is required like `test`: missing is not green.
  assert.deepEqual(
    checkProblems([run('guards'), run('quality'), run('test')], ['guards', 'quality', 'test', 'redaction']),
    ['redaction has not run'],
  );
  assert.deepEqual(checkProblems([...GREEN, run('web-e2e', 'failure')], ['guards']), ['web-e2e is failure']);
  // Code scanning's own check (`CodeQL`: failure when the pull request brings an alert at or over the
  // repository's threshold) is not required by branch protection; the gate stops on it all the same,
  // and passes the neutral it gives for alerts below the threshold.
  assert.deepEqual(checkProblems([...GREEN, run('CodeQL', 'failure')], ['guards', 'quality', 'test']), ['CodeQL is failure']);
  assert.deepEqual(checkProblems([...GREEN, run('CodeQL', 'neutral')], ['guards', 'quality', 'test']), []);
  assert.deepEqual(checkProblems([run('guards', null, 'in_progress')], ['guards']), ['guards is in_progress']);
  // The same name twice: one red run is red.
  assert.deepEqual(checkProblems([run('changes'), run('changes', 'cancelled')], []), ['changes is cancelled']);
});

test('mergeChecks: a reviewed, green, up-to-date pull request passes', () => {
  const checks = merge();
  assert.deepEqual(failed(checks), []);
  assert.match(render(checks), /RESULT ok$/);
});

test('mergeChecks: draft, behind, red checks and a closed pull request each fail', () => {
  assert.deepEqual(failed(merge({ pr: pr({ draft: true }) })), ['ready']);
  assert.deepEqual(failed(merge({ behindBy: 2 })), ['up-to-date']);
  assert.deepEqual(failed(merge({ runs: [...GREEN, run('quality', 'failure')] })), ['checks']);
  // The redaction acceptance must have run (host-ci on #1619).
  assert.deepEqual(failed(merge({ runs: GREEN.filter((r) => r.name !== 'redaction') })), ['checks']);
  assert.deepEqual(failed(merge({ pr: pr({ state: 'closed', merged: true }) })), ['open']);
  assert.match(render(merge({ pr: pr({ draft: true }), behindBy: 1 })), /RESULT failed=ready,up-to-date$/);
});

test('mergeChecks: every seat the paths require has passed this head', () => {
  const files = ['packages/kernel/src/redaction/a.ts'];
  assert.deepEqual(failed(merge({ files })), ['reviews']); // credentials has no verdict
  assert.deepEqual(failed(merge({ files, comments: [verdict('kernel'), verdict('credentials')] })), []);
  const blocked = merge({ files, comments: [verdict('kernel'), verdict('credentials', HEAD.slice(0, 8), 'block')] });
  assert.match(blocked.find((c) => c.name === 'reviews').detail, /credentials: block/);
  // A push after the verdict needs a new one; a merge of main does not.
  const commits = [{ sha: '1111111aaaa', parents: ['p0'] }, { sha: HEAD, parents: ['1111111aaaa'] }];
  assert.deepEqual(failed(merge({ commits, comments: [verdict('kernel', '1111111')] })), ['reviews']);
  commits[1].parents = ['1111111aaaa', 'main1'];
  assert.deepEqual(failed(merge({ commits, comments: [verdict('kernel', '1111111')] })), []);
});

test('mergeChecks: a console change also needs web-e2e to have succeeded', () => {
  const files = ['packages/web/src/a.tsx'];
  const comments = [verdict('ux')];
  assert.deepEqual(failed(merge({ files, comments })), ['checks']); // web-e2e has not run
  assert.deepEqual(failed(merge({ files, comments, runs: [...GREEN, run('web-e2e', 'skipped')] })), ['checks']);
  assert.deepEqual(failed(merge({ files, comments, runs: [...GREEN, run('web-e2e')] })), []);
});

test('mergeChecks: hot docs are the steward’s; docs and the steward need no handoff section', () => {
  const docs = { files: ['docs/STATUS.md'], comments: [], pr: pr({ title: RECORD, body: '' }) };
  assert.deepEqual(failed(merge(docs)), ['steward-only']);
  assert.deepEqual(failed(merge({ ...docs, steward: true })), []);
  // --steward is the owner's merge thread: a collaborator's PR cannot be a record PR.
  const theirs = merge({ ...docs, steward: true, pr: pr({ title: RECORD, body: '', author_association: 'COLLABORATOR' }) });
  assert.deepEqual(failed(theirs), ['steward-only']);
  assert.match(theirs.find((c) => c.name === 'steward-only').detail, /not by the repository owner/);
  // Under another title neither this gate nor the patrol would count it as a record.
  const untitled = merge({ ...docs, steward: true, pr: pr({ title: 'docs: record the merges', body: '' }) });
  assert.deepEqual(failed(untitled), ['steward-only']);
  assert.match(untitled.find((c) => c.name === 'steward-only').detail, /docs\(status\)/);
  assert.deepEqual(failed(merge({ files: ['docs/a.md'], comments: [], pr: pr({ body: '' }) })), []);
  assert.deepEqual(failed(merge({ pr: pr({ body: 'no section' }) })), ['handoff']);
  assert.deepEqual(failed(merge({ files: [] })), ['reviews']); // an empty change is not a pass
});

test('mergeChecks: a record past the day’s cap waits for tomorrow’s batch', () => {
  const landed = (...times) => times.map((at) => ({ at, subject: 'docs(status): record' }));
  const record = (records, over = {}) =>
    merge({ files: ['docs/STATUS.md'], comments: [], pr: pr({ title: RECORD }), steward: true, records: { commits: [], now: NOON, max: 2, ...records }, ...over });
  const detail = (checks) => checks.find((c) => c.name === 'record-batches').detail;
  const two = landed('2026-12-26T00:10:00Z', '2026-12-26T09:00:00Z');

  assert.deepEqual(failed(record({ commits: two.slice(1) })), []);
  const third = record({ commits: two });
  assert.deepEqual(failed(third), ['record-batches']);
  assert.match(detail(third), /2026-12-26 \(UTC\) already has 2 record commit\(s\), the cap is 2.*攒到明天这批/);
  // The cap is loop.json's, and the day is the patrol's: yesterday's records and other commits do not count.
  assert.deepEqual(failed(record({ commits: two, max: 3 })), []);
  assert.deepEqual(failed(record({ commits: [...landed('2026-12-25T23:59:00Z', '2026-12-26T01:00:00Z'), { at: '2026-12-26T02:00:00Z', subject: 'docs(plan): x' }] })), []);
  // Without --steward it is the title that makes it a record; any other pull request is not asked.
  assert.deepEqual(failed(record({ commits: two }, { steward: false, files: ['docs/state/stage.json'] })), ['record-batches']);
  assert.deepEqual(failed(merge({ records: { commits: two, now: NOON, max: 2 } })), []);
  // A cap nobody can read lets nothing through.
  assert.deepEqual(failed(record({ max: undefined })), ['record-batches']);

  // Let through on purpose: the reason stays in the output, and only when it was needed.
  const why = '1234 blocks v0.79.0 and has to be registered before it';
  const through = record({ commits: two, overCap: why });
  assert.deepEqual(failed(through), []);
  assert.match(render(through), new RegExp(`^PASS record-batches — .*already has 2 .*let through: ${why}$`, 'm'));
  assert.doesNotMatch(detail(record({ overCap: why })), /let through/);
});

const STATUS_MD = (status) => `## 4. 遗留清单\n| 681 | item | P2 | lane | ${status} |\n## 5. 更新规则\n`;
const release = (over = {}) =>
  releaseChecks({
    pr: pr({
      title: 'chore(main): release 0.70.1',
      head: { sha: HEAD, ref: 'release-please--branches--main--components--nexttime-ai' },
      body: '### ⚠ 升级须知\n**这一版是什么**\n**已知问题 / Known issues**\n**回滚 / Rollback**',
    }),
    runs: GREEN,
    behindBy: 0,
    statusMd: STATUS_MD('开放'),
    audit: { ok: true, detail: '' },
    ...over,
  });

test('RELEASE_AUDITS: every lockfile in the repository is audited before a release', () => {
  const lockfiles = execFileSync('git', ['ls-files', '--', '*package-lock.json', '*pnpm-lock.yaml'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const audited = new Set(RELEASE_AUDITS.map((a) => a.dir));
  assert.ok(lockfiles.includes('pnpm-lock.yaml'));
  assert.deepEqual(lockfiles.filter((f) => !audited.has(dirname(f))), []);
});

test('releaseChecks: a release PR with notes, green checks, no blocker and a clean audit passes', () => {
  assert.deepEqual(failed(release()), []);
});

test('RELEASE_STATUS: every name is a release check, and what it leaves out is held elsewhere', () => {
  const names = release().map((c) => c.name);
  assert.deepEqual(RELEASE_STATUS.filter((n) => !names.includes(n)), []);
  // Branch protection holds the checks and "not behind"; the `quality` job runs the audits on a release PR.
  assert.deepEqual(names.filter((n) => !RELEASE_STATUS.includes(n)), ['open', 'checks', 'up-to-date', 'audit']);
  const ci = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /startsWith\(github\.head_ref, 'release-please--'\)[^\n]*\n\s+run: node scripts\/pr-gate\.mjs audit\n/);
  const gate = readFileSync(join(REPO_ROOT, '.github/workflows/review-gate.yml'), 'utf8');
  assert.ok(gate.includes(`--only ${STATUS_CHECKS} --status review-gate`), 'the tests judge the status by the checks the workflow names');
});

test('public-text: an internal address in the title or body stops a merge and a release', () => {
  const address = ['10', '1', '2', '3'].join('.');
  assert.deepEqual(failed(merge()), []);
  assert.deepEqual(failed(merge({ pr: pr({ title: `fix(kernel): reach ${address}` }) })), ['public-text']);
  const said = merge({ pr: pr({ body: `## 合入后由合并线程写入的状态\n- ran on ${address}` }) }).find((c) => c.name === 'public-text');
  // By place, never by the text: the status and the run's log are public.
  assert.deepEqual(said.problems, ['the body, line 2: an internal address']);
  const notes = pr({ title: 'chore(main): release 0.70.1', head: { sha: HEAD, ref: 'release-please--branches--main' }, body: `升级须知 这一版是什么 已知问题 回滚 ${address}` });
  assert.deepEqual(failed(release({ pr: notes })), ['public-text']);
});

test('releaseChecks: each gate fails on its own', () => {
  assert.deepEqual(failed(release({ pr: pr() })), ['release-pr', 'notes']);
  assert.deepEqual(failed(release({ behindBy: 1 })), ['up-to-date']);
  assert.deepEqual(failed(release({ statusMd: STATUS_MD('开放（发版前必须关闭）') })), ['blockers']);
  assert.deepEqual(failed(release({ statusMd: STATUS_MD('已关闭（#1；原标发版前必须关闭）') })), []);
  // quality and test may not be skipped on a release.
  assert.deepEqual(failed(release({ runs: [run('guards'), run('quality', 'skipped'), run('test')] })), ['checks']);
  // A skipped audit is a failed gate, never RESULT ok.
  const skipped = release({ audit: { ok: false, detail: 'skipped (--skip-audit)' } });
  assert.match(render(skipped), /FAIL audit — skipped[\s\S]*RESULT failed=audit$/);
});

test('releaseChecks: the freeze for this version needs every task merged and every listed row closed', () => {
  const freeze = {
    version: '0.70.1',
    since: '2026-12-13',
    tasks: [
      { id: 'W3-3b', what: 'no-progress judgment', mergedIn: 1795 },
      { id: 'W3-3c', what: 'chain-end notice', mergedIn: null },
    ],
    legacy: [681],
  };
  const pending = release({ freeze, merged: new Map([[1795, true]]) });
  assert.deepEqual(failed(pending), ['freeze']);
  const detail = pending.find((c) => c.name === 'freeze').detail;
  assert.match(detail, /W3-3c is not merged yet/);
  assert.match(detail, /legacy 681 is listed in the freeze and still open/);
  const done = { ...freeze, tasks: freeze.tasks.map((t) => ({ ...t, mergedIn: t.mergedIn ?? 1796 })) };
  const both = new Map([[1795, true], [1796, true]]);
  const closed = STATUS_MD('已关闭（#1）');
  assert.deepEqual(failed(release({ freeze: done, merged: both, statusMd: closed })), []);
  // A number that is not a merged pull request does not count.
  const notMerged = release({ freeze: done, merged: new Map([[1795, true], [1796, false]]), statusMd: closed });
  assert.match(notMerged.find((c) => c.name === 'freeze').detail, /W3-3c: #1796 is not a merged pull request/);
  // No freeze, or one for a later version, does not apply.
  assert.deepEqual(failed(release()), []);
  assert.deepEqual(failed(release({ freeze: { ...freeze, version: '0.71.0' } })), []);
  // One for an earlier version nobody cleared stops the release.
  const stale = release({ freeze: { ...done, version: '0.70.0' }, merged: both });
  assert.deepEqual(failed(stale), ['freeze']);
  assert.match(stale.find((c) => c.name === 'freeze').detail, /still freezes 0\.70\.0 .*clear release\.freeze/);
});

test('freezeProblems: nothing to judge without a freeze or a release version', () => {
  assert.equal(freezeProblems({}).detail, 'no release freeze');
  assert.deepEqual(freezeProblems({ freeze: { version: '0.71.0', tasks: [], legacy: [] } }).problems, []);
});

test('gateSourceCheck: the gate run from a PR branch is the PR\'s own gate, not a pass', () => {
  assert.equal(gateSourceCheck([], 'main').ok, true);
  const drifted = gateSourceCheck(['scripts/pr-gate.mjs'], 'main');
  assert.equal(drifted.ok, false);
  assert.match(drifted.detail, /scripts\/pr-gate\.mjs differ from main: run the gate from a checkout of the latest main/);
  assert.match(render([drifted]), /RESULT failed=gate-source$/);
});

test('mergeChecks: a label in labelSeats adds its seat, and the owner must give it', () => {
  const web = { runs: [...GREEN, run('web-e2e')], files: ['packages/web/src/a.tsx'] };
  const ux = verdict('ux');
  assert.deepEqual(failed(merge({ ...web, comments: [ux] })), []);
  // A label ever put on the PR (prLabels) asks for kernel here; a collaborator cannot give it.
  const raised = merge({ ...web, comments: [ux, verdict('kernel', undefined, 'pass', 'COLLABORATOR')], labels: ['ratchet-raise'] });
  assert.deepEqual(failed(raised), ['reviews']);
  assert.match(raised.find((c) => c.name === 'reviews').detail, /kernel: no verdict by the repository owner/);
  assert.deepEqual(failed(merge({ ...web, comments: [ux, verdict('kernel')], labels: ['ratchet-raise'] })), []);
  // Without `labels`, the PR's current labels are read.
  const current = { ...web, pr: pr({ labels: [{ name: 'ratchet-raise' }] }) };
  assert.deepEqual(failed(merge({ ...current, comments: [ux] })), ['reviews']);
});

// The base's stage.json and a map that asks the ux seat what it judged against.
const STAGE = {
  inputs: [
    { id: 'design-round-4', tasks: ['console-7a', 'console-8'] },
    { id: 'round-1', tasks: ['遗留 530', 'console-8'] },
    { id: 'declined-1', declined: 'not in this stage' },
  ],
  lanes: { B: { queue: ['console-align', 'console-7a', 'console-8', '遗留 530'].map((id) => ({ id })) } },
};
const REF_MAP = { ...MAP, verdictRef: { seats: ['ux'], since: '2026-12-26T00:00:00Z', plain: ['dod'] } };
const AFTER = '2026-12-26T00:00:00Z';
/** The `reviews` check of a console pull request whose ux seat passed the head, `ref` and `at` given. */
const uxPassed = ({ ref, at = AFTER, ...over } = {}) => {
  const body = `<!-- review-verdict seat=ux head=${HEAD} verdict=pass${ref ? ` ref=${ref}` : ''} -->`;
  const checks = merge({
    files: ['packages/web/src/a.tsx'],
    runs: [...GREEN, run('web-e2e')],
    comments: trustedBodies([{ at, body, association: 'OWNER' }]),
    map: REF_MAP,
    stage: STAGE,
    ...over,
  });
  assert.deepEqual(failed(checks).filter((n) => n !== 'reviews'), []);
  return checks.find((c) => c.name === 'reviews');
};
const claiming = (item) => pr({ body: `认领：${item}\n## 合入后由合并线程写入的状态\n- …` });

test('mergeChecks: a pass of a verdictRef seat says what it was judged against', () => {
  const bare = uxPassed();
  assert.equal(bare.ok, false);
  assert.equal(bare.detail, 'ux: the verdict does not say what it was judged against — add ref=<input id> (docs/state/stage.json inputs) or ref=dod (dev-loop §3)');
  // The checklist will do for a pull request that comes from no input; so will an input's id.
  assert.equal(uxPassed({ ref: 'dod' }).ok, true);
  assert.equal(uxPassed({ ref: 'dod', pr: claiming('console-align') }).ok, true);
  assert.equal(uxPassed({ ref: 'design-round-4' }).ok, true);
  const unknown = uxPassed({ ref: 'design-round-5' });
  assert.equal(unknown.ok, false);
  assert.match(unknown.detail, /^ux: ref=design-round-5 is not an input of .*: use ref=design-round-4 or ref=round-1 or ref=declined-1 or ref=dod$/);
});

test('mergeChecks: a verdict from before verdictRef.since is not asked; one of an unknown time is', () => {
  assert.equal(uxPassed({ at: '2026-12-25T23:59:59Z' }).ok, true);
  assert.equal(uxPassed({ at: '2026-12-25T23:59:59Z', pr: claiming('console-7a') }).ok, true);
  assert.equal(uxPassed({ at: AFTER }).ok, false);
  assert.equal(uxPassed({ at: null }).ok, false);
});

test('mergeChecks: a pull request that claims a task of an input is judged against that input', () => {
  const claims = { pr: claiming('console-7a') };
  const checklist = uxPassed({ ...claims, ref: 'dod' });
  assert.equal(checklist.ok, false);
  assert.equal(checklist.detail, 'ux: this pull request claims console-7a, which comes from input design-round-4: the verdict must be judged against it (ref=design-round-4)');
  assert.equal(uxPassed({ ...claims, ref: 'design-round-4' }).ok, true);
  assert.equal(uxPassed({ ...claims, ref: 'round-1' }).ok, false); // an input, but not this one's
  assert.match(uxPassed(claims).detail, /does not say what .*; ux: this pull request claims console-7a/);
  // By its title, by a legacy number, or by the `pr` the queue binds an item to.
  assert.equal(uxPassed({ ref: 'dod', pr: pr({ title: 'feat(web): console-7a tokens' }) }).ok, false);
  assert.match(uxPassed({ ref: 'dod', pr: claiming('遗留 530') }).detail, /claims 遗留 530, which comes from input round-1:/);
  const bound = { ...STAGE, lanes: { B: { queue: [{ id: 'console-7a', pr: 9 }] } } };
  assert.equal(uxPassed({ ref: 'dod', stage: bound, pr: pr({ number: 9 }) }).ok, false);
  assert.equal(uxPassed({ ref: 'dod', stage: bound, pr: pr({ number: 10 }) }).ok, true);
  // An item in two inputs: either one, and the message names both.
  const both = { pr: claiming('console-8') };
  assert.equal(uxPassed({ ...both, ref: 'design-round-4' }).ok, true);
  assert.equal(uxPassed({ ...both, ref: 'round-1' }).ok, true);
  assert.match(uxPassed({ ...both, ref: 'dod' }).detail, /from input design-round-4 or round-1: .*\(ref=design-round-4 or ref=round-1\)$/);
});

test('mergeChecks: only a seat of verdictRef is asked, and only when its pass would count', () => {
  const kernel = trustedBodies([{ at: AFTER, body: line('kernel'), association: 'OWNER' }]);
  assert.deepEqual(failed(merge({ map: REF_MAP, stage: STAGE, comments: kernel, pr: claiming('console-7a') })), []);
  // A map without the key asks nobody.
  assert.equal(uxPassed({ map: MAP, pr: claiming('console-7a') }).ok, true);
  // A block, a stale pass and a missing verdict say what they said before, and nothing more.
  const detail = (comments, over) => uxPassed({ comments, ...over }).detail;
  assert.equal(detail([verdict('ux', undefined, 'block')]), 'ux: block');
  assert.equal(detail([]), 'ux: no verdict');
  assert.match(detail([verdict('ux', '1111111')]), /^ux: passed 1111111, but the head abcdef12 has later changes$/);
});

test('mergeChecks: without a stage.json on the base only the plain references can be checked', () => {
  const none = { stage: undefined, pr: claiming('console-7a') };
  assert.equal(uxPassed({ ...none, ref: 'dod' }).ok, true);
  assert.match(uxPassed(none).detail, /^ux: the verdict does not say what it was judged against/);
  const named = uxPassed({ ...none, ref: 'design-round-4' });
  assert.equal(named.ok, false);
  assert.match(named.detail, /^ux: ref=design-round-4 cannot be looked up: main has no docs\/state\/stage\.json to look inputs up in, so only ref=dod is accepted$/);
});

test('unlessMissing: a file the base does not have is undefined; any other failure is an error', () => {
  const failing = (stderr) => () => {
    throw new Error(`Command failed: gh api repos/o/r/contents/x\n${stderr}`);
  };
  assert.equal(unlessMissing(() => '{}'), '{}');
  assert.equal(unlessMissing(failing('gh: Not Found (HTTP 404)')), undefined);
  assert.throws(() => unlessMissing(failing('gh: Server Error (HTTP 502)')), /HTTP 502/);
});

test('GATE_SOURCES: every script the gate loads is compared with the base', () => {
  const loaded = new Set();
  const walk = (file) => {
    if (loaded.has(file)) return;
    loaded.add(file);
    for (const m of readFileSync(join(REPO_ROOT, file), 'utf8').matchAll(/^(?:import|\}) .*from '(\.[^']+)';$/gm)) walk(join(dirname(file), m[1]));
  };
  walk('scripts/pr-gate.mjs');
  assert.deepEqual([...GATE_SOURCES].sort(), [...loaded].sort());
});

// A change to what decides a merge is reviewed as one: scripts/claims.mjs became a gate source
// while the map still routed it as an ordinary script.
test('GATE_SOURCES: the real map routes each of them as R3 to the host-ci seat', () => {
  const map = JSON.parse(readFileSync(join(REPO_ROOT, REVIEW_MAP), 'utf8'));
  for (const file of GATE_SOURCES) {
    const routed = route(map, [file]);
    assert.equal(routed.risk, 'R3', file);
    assert.ok(routed.seats.includes('host-ci'), file);
  }
});

test('mergeChecks: a seat looks again at an R3 file of its own that main changed under its pass', () => {
  // p1 is the work, m2 and HEAD merge main in; what main had changed by then is `brought`.
  const HANDLERS = 'packages/kernel/src/redaction/handlers.ts'; // R3, credentials and kernel
  const commits = [
    { sha: 'aaaaaaa1', parents: ['p0'] },
    { sha: 'bbbbbbb2', parents: ['aaaaaaa1', 'main1'] },
    { sha: HEAD, parents: ['bbbbbbb2', 'main2'] },
  ];
  const reviews = ({ files = [HANDLERS], brought = {}, credentials = 'aaaaaaa', kernel = 'aaaaaaa' } = {}) =>
    merge({
      files,
      commits,
      baseSide: ({ parents: [, to] }) => ({ files: brought[to] ?? [], from: `fork-of-${to}`, to }),
      comments: [verdict('credentials', credentials), verdict('kernel', kernel)],
    }).find((c) => c.name === 'reviews');

  const red = reviews({ brought: { main2: [HANDLERS, 'docs/x.md'] } });
  assert.equal(red.ok, false);
  assert.equal(
    red.detail,
    ['kernel', 'credentials'].map((seat) => `${seat}: main changed ${HANDLERS} after your pass (commits fork-of-..main2) — look at the merged file and give a verdict on ${HEAD.slice(0, 8)}`).join('; '),
  );
  // Each merge after the pass counts, not the last one only.
  assert.match(reviews({ brought: { main1: [HANDLERS] } }).detail, /\.\.main1\)/);
  // A seat that gave its verdict again on the merged head is not asked a second time; the other one is.
  const again = reviews({ brought: { main2: [HANDLERS] }, credentials: HEAD.slice(0, 8) }).detail;
  assert.doesNotMatch(again, /credentials/);
  assert.match(again, /^kernel: main changed/);
  // The merge came before the pass: the seat saw the merged file.
  assert.equal(reviews({ brought: { main1: [HANDLERS] }, credentials: 'bbbbbbb', kernel: 'bbbbbbb' }).ok, true);
  // Another file, though of the same seat and at R3.
  assert.equal(reviews({ brought: { main2: ['packages/kernel/src/redaction/other.ts'] } }).ok, true);
  // The same file, at R1: CI answers for how the two changes go together.
  const plain = 'packages/kernel/src/a.ts';
  assert.equal(reviews({ files: [HANDLERS, plain], brought: { main2: [plain] } }).ok, true);
});

test('mergeChecks: a file both sides changed is asked only of the seats its own R3 rule names', () => {
  const web = 'packages/web/src/a.tsx';
  const file = 'packages/kernel/src/redaction/a.ts';
  const merged = merge({
    runs: [...GREEN, run('web-e2e')],
    files: [web, file],
    commits: [{ sha: 'aaaaaaa1', parents: ['p0'] }, { sha: HEAD, parents: ['aaaaaaa1', 'main1'] }],
    baseSide: () => ({ files: [web, file], from: 'f0', to: 'main1' }),
    comments: ['credentials', 'kernel', 'ux'].map((seat) => verdict(seat, 'aaaaaaa')),
  });
  const { detail } = merged.find((c) => c.name === 'reviews');
  assert.doesNotMatch(detail, /ux/);
  assert.equal(detail.split('; ').length, 2);
});

// One side's change to ci.yml, as GitHub's patch text.
const patchOf = (...lines) => ['@@ -120,6 +120,9 @@ jobs:', '         run: node --test scripts/other.test.mjs', ...lines].join('\n');
const ADDS_TEST = patchOf('+      - name: Staging log scrub unit tests (scripts/scrub-logs.mjs)', '+        run: node --test scripts/scrub-logs.test.mjs', '+');
const ADDS_CONDITION = patchOf("+    if: github.event_name == 'push'");

test('onlyAddsChecks: a registered check, a new name for a step or a comment; anything else on a line is not', () => {
  assert.equal(onlyAddsChecks(ADDS_TEST), true);
  assert.equal(onlyAddsChecks(patchOf('+        run: node --test scripts/a.test.mjs scripts/guards/b.test.mjs')), true);
  assert.equal(onlyAddsChecks(patchOf('+          scripts/guards/soft-fail.test.mjs')), true);
  assert.equal(onlyAddsChecks(patchOf('+      - name: A guard', '+        run: node scripts/guards/soft-fail.mjs')), true);
  assert.equal(onlyAddsChecks(patchOf('-      # the old reason', '+      # the new reason')), true);
  assert.equal(onlyAddsChecks(patchOf('-      - name: Claim board (§2.1 lanes)', '+      - name: Claim board (§2.1)')), true); // #1940 and #1937
  // Another step in its place, or a name that moved to another list, is not a new name.
  assert.equal(onlyAddsChecks(patchOf('-      - name: A', '-        run: node --test scripts/a.test.mjs', '+      - name: B', '+        run: node --test scripts/b.test.mjs')), false);
  assert.equal(onlyAddsChecks(patchOf('-          - name: A', '+      - name: B')), false);
  for (const line of [
    ADDS_CONDITION,
    '-        run: node --test scripts/a.test.mjs',
    '-      - name: A guard',
    '+        run: node --test scripts/a.test.mjs || true',
    '+        run: node scripts/guards/a.mjs --skip',
    '+        run: node scripts/release-channel.mjs',
    '+        continue-on-error: true',
    '+    needs: changes',
    '+      contents: write',
    '+      - uses: actions/checkout@v7',
    '-',
  ]) {
    assert.equal(onlyAddsChecks(`${ADDS_TEST}\n${line}`), false, line);
  }
  assert.equal(onlyAddsChecks(undefined), false); // a patch GitHub left out was not read
});

test('mergeChecks: ci.yml changed on both sides is looked at again unless both only add checks', () => {
  const detail = (own, theirs, file = '.github/workflows/ci.yml') =>
    merge({
      files: [file],
      map: { ...MAP, rules: [{ name: 'ci', risk: 'R3', seats: ['kernel'], paths: ['.github/workflows/**'] }] },
      commits: [{ sha: 'aaaaaaa1', parents: ['p0'] }, { sha: HEAD, parents: ['aaaaaaa1', 'main1'] }],
      baseSide: () => ({ files: [file], from: 'f0', to: 'main1', patch: () => theirs }),
      ownPatch: () => own,
      comments: [verdict('kernel', 'aaaaaaa')],
    }).find((c) => c.name === 'reviews').detail;
  assert.equal(detail(ADDS_TEST, ADDS_TEST), 'R3: kernel');
  // A condition on the job, and a step added to it as if it ran every time: green, and weaker.
  assert.match(detail(ADDS_TEST, ADDS_CONDITION), /^kernel: main changed \.github\/workflows\/ci\.yml/);
  assert.match(detail(ADDS_CONDITION, ADDS_TEST), /^kernel: main changed/);
  // Only ci.yml collects such lines from everybody.
  assert.match(detail(ADDS_TEST, ADDS_TEST, '.github/workflows/staging.yml'), /^kernel: main changed \.github\/workflows\/staging\.yml/);
});

test('baseSide: what the second parent changed since the two parents diverged; once asks for a pair once', () => {
  const asked = [];
  const compare = once((a, b) => {
    asked.push(`${a}...${b}`);
    return { merge_base_commit: { sha: 'fork' }, files: [{ filename: 'a.ts', patch: '+a' }, { filename: 'b.ts' }] };
  });
  const c = { sha: 'm', parents: ['mine', 'theirs'] };
  const { patch, ...side } = baseSide(compare, c);
  assert.deepEqual(side, { files: ['a.ts', 'b.ts'], from: 'fork', to: 'theirs' });
  assert.deepEqual(['a.ts', 'b.ts', 'c.ts'].map(patch), ['+a', undefined, undefined]);
  baseSide(compare, c);
  compare('theirs', 'mine');
  assert.deepEqual(asked, ['mine...theirs', 'theirs...mine']);
  // A file past the 300th that compare lists is one of them (legacy 1203).
  const cut = () => ({ merge_base_commit: { sha: 'fork' }, files: Array.from({ length: 300 }, (_, k) => ({ filename: `f${k}.ts` })) });
  const past = baseSide(cut, c, (args) => (args.slice(-2).join(' ') === 'fork theirs' ? 'f0.ts\0past.ts\0' : undefined));
  assert.deepEqual(past.files, ['f0.ts', 'past.ts']);
});

test('baseMergeTester: two parents, the second on the base, and only what it brought', () => {
  // Branch p changed mine.ts; main1 (on main) changed a.ts and b.ts since they diverged.
  const files = (...names) => ({ files: names.map((filename) => ({ filename })) });
  const table = {
    'p...m': files('a.ts', 'b.ts'), // a normal merge brings main1's files
    'p...main1': files('a.ts', 'b.ts'),
    'main1...m': files('mine.ts'), // and differs from main1 only where the branch changed
    'main1...p': files('mine.ts'),
    'p...x': files('a.ts', 'mine.ts'), // an edit slipped into the merge
    'p...o': files(), // -s ours: keeps p's tree, changes nothing
    'main1...o': files('a.ts', 'b.ts', 'mine.ts'), // so it differs from main1 where main1 changed
    'p...other1': files('a.ts', 'b.ts'),
    'other1...m': files('mine.ts'),
    'other1...p': files('mine.ts'),
  };
  const compare = (a, b) => (a === 'main' ? { ahead_by: b === 'main1' ? 0 : 2 } : table[`${a}...${b}`]);
  const isBaseMerge = baseMergeTester(compare, 'main');
  assert.equal(isBaseMerge({ sha: 'm', parents: ['p', 'main1'] }), true);
  assert.equal(isBaseMerge({ sha: 'm', parents: ['p', 'other1'] }), false); // not on main
  assert.equal(isBaseMerge({ sha: 'x', parents: ['p', 'main1'] }), false); // changed mine.ts
  assert.equal(isBaseMerge({ sha: 'm', parents: ['p'] }), false);
  // Legacy 1013: a merge that takes the branch's side records main1 as merged without bringing it;
  // the squash would revert a.ts and b.ts on main.
  assert.equal(isBaseMerge({ sha: 'o', parents: ['p', 'main1'] }), false);
});

test('baseMergeTester: a stack records the squash of its lower layer with -s ours (stack-advance)', () => {
  // q is the upper layer: the lower layer's lower.ts and its own upper.ts. sq squashed the lower
  // layer onto main, so the recorded merge s keeps q's tree and differs from sq only in upper.ts.
  const files = (...names) => ({ files: names.map((filename) => ({ filename })) });
  const table = {
    'q...s': files(),
    'q...sq': files('lower.ts'),
    'sq...s': files('upper.ts'),
    'sq...q': files('lower.ts', 'upper.ts'),
  };
  const compare = (a, b) => (a === 'main' ? { ahead_by: 0 } : table[`${a}...${b}`]);
  assert.equal(baseMergeTester(compare, 'main')({ sha: 's', parents: ['q', 'sq'] }), true);
  // A list at the compare API's cap is not trusted, in either direction, when git cannot complete it.
  const many = { ...files(...Array.from({ length: 300 }, (_, k) => `f${k}.ts`)), merge_base_commit: { sha: 'sq' } };
  const capped = (a, b) => (a === 'sq' && b === 's' ? many : compare(a, b));
  assert.equal(baseMergeTester(capped, 'main')({ sha: 's', parents: ['q', 'sq'] }), false);
});

test('baseMergeTester: a file of the base that the merge dropped shows under the name it was renamed from (legacy 1301)', () => {
  // main1 added theirs.ts and the branch added the like mine.ts; the merge kept only mine.ts. compare
  // pairs the two as one rename, so theirs.ts is nowhere but in previous_filename.
  const renamed = (filename, previous_filename) => ({ files: [{ filename, previous_filename }] });
  const files = (...names) => ({ files: names.map((filename) => ({ filename })) });
  const table = {
    'p...main1': files('theirs.ts'),
    'main1...p': files('mine.ts'),
    'p...o': files(), // kept p's tree
    'main1...o': renamed('mine.ts', 'theirs.ts'),
    'p...m': files('theirs.ts'), // the whole merge keeps both
    'main1...m': files('mine.ts'),
  };
  const compare = (a, b) => (a === 'main' ? { ahead_by: 0 } : table[`${a}...${b}`]);
  assert.equal(baseMergeTester(compare, 'main')({ sha: 'o', parents: ['p', 'main1'] }), false);
  assert.equal(baseMergeTester(compare, 'main')({ sha: 'm', parents: ['p', 'main1'] }), true);
  // A rename that is the base's own, or the branch's own, is on both sides of the comparison.
  const own = { 'p...main1': renamed('new.ts', 'old.ts'), 'p...m': renamed('new.ts', 'old.ts'), 'main1...p': renamed('b.ts', 'a.ts'), 'main1...m': renamed('b.ts', 'a.ts') };
  assert.equal(baseMergeTester((a, b) => (a === 'main' ? { ahead_by: 0 } : own[`${a}...${b}`]), 'main')({ sha: 'm', parents: ['p', 'main1'] }), true);
  // Paired another way in the merge than on the branch: the same files all the same.
  const other = { ...own, 'main1...p': files('a.ts', 'b.ts') };
  assert.equal(baseMergeTester((a, b) => (a === 'main' ? { ahead_by: 0 } : other[`${a}...${b}`]), 'main')({ sha: 'm', parents: ['p', 'main1'] }), true);
  const split = { ...own, 'main1...m': files('a.ts', 'b.ts') }; // was asked about for nothing
  assert.equal(baseMergeTester((a, b) => (a === 'main' ? { ahead_by: 0 } : split[`${a}...${b}`]), 'main')({ sha: 'm', parents: ['p', 'main1'] }), true);
});

test('filesOf: a list at the compare API\'s cap is read from git, or is not known (legacy 1203)', () => {
  const listed = (n) => ({ merge_base_commit: { sha: 'fork' }, files: Array.from({ length: n }, (_, k) => ({ filename: `f${k}.ts` })) });
  const never = () => assert.fail('GitHub had the whole list');
  assert.deepEqual(filesOf(listed(2), 'b', never), ['f0.ts', 'f1.ts']);
  assert.equal(filesOf(listed(299), 'b', never).length, 299);
  assert.deepEqual(filesOf({ files: [] }, 'b', never), []);
  // An answer without a list is not known, which is not the same as nothing changed.
  assert.equal(filesOf({}, 'b', never), undefined);
  assert.equal(filesOf({ files: null }, 'b', never), undefined);

  // `answers` by command: what each call of it gives, in turn.
  const asked = [];
  const fake = (answers) => (args) => {
    asked.push(args.join(' '));
    return answers[args[0]].shift();
  };
  const whole = 'f0.ts\0dir/naïve name.ts\0';
  assert.deepEqual(filesOf(listed(300), 'b', fake({ diff: [whole] })), ['f0.ts', 'dir/naïve name.ts']);
  assert.deepEqual(asked.splice(0), ['diff --name-only --no-renames -z fork b']); // the span is from GitHub's merge base
  // The checkout lacks the branch's commits: they are fetched, once.
  assert.deepEqual(filesOf(listed(300), 'b', fake({ diff: [undefined, whole], fetch: [''] })), ['f0.ts', 'dir/naïve name.ts']);
  assert.deepEqual(asked.splice(0), ['diff --name-only --no-renames -z fork b', 'fetch --quiet --no-tags origin fork b', 'diff --name-only --no-renames -z fork b']);
  assert.equal(filesOf(listed(300), 'b', fake({ diff: [undefined], fetch: [undefined] })), undefined);
  assert.equal(filesOf(listed(300), 'b', fake({ diff: [undefined, undefined], fetch: [''] })), undefined);
});

test('baseMergeTester: a merge that brings more files than compare lists is still told apart (legacy 1203)', () => {
  // main1 brought 348 files, as main did to #1912; the branch's own is mine.ts.
  const brought = Array.from({ length: 348 }, (_, k) => `f${k}.ts`);
  const r = (...names) => ({ merge_base_commit: { sha: 'fork' }, files: names.slice(0, 300).map((filename) => ({ filename })) });
  const table = { 'p...m': r(...brought), 'p...main1': r(...brought), 'main1...m': r('mine.ts'), 'main1...p': r('mine.ts') };
  const compare = (a, b) => (a === 'main' ? { ahead_by: 0 } : table[`${a}...${b}`]);
  const m = { sha: 'm', parents: ['p', 'main1'] };
  const gitOf = (inMerge) => (args) => `${(args.at(-1) === 'm' ? inMerge : brought).join('\0')}\0`;
  assert.equal(baseMergeTester(compare, 'main', gitOf(brought))(m), true);
  // An edit slipped into the merge, past the 300th file: GitHub's list would not have shown it.
  assert.equal(baseMergeTester(compare, 'main', gitOf([...brought, 'slipped.ts']))(m), false);
  // Without git the merge is not vouched for.
  assert.equal(baseMergeTester(compare, 'main')(m), false);
  assert.equal(baseMergeTester(compare, 'main', () => undefined)(m), false);
});

test('compareCommits: reads compare page by page past the 250 commits pulls/<n>/commits stops at', () => {
  const all = Array.from({ length: 260 }, (_, k) => ({ sha: `c${k}`, parents: [{ sha: k === 0 ? 'base' : `c${k - 1}` }] }));
  const asked = [];
  const getJson = (path) => {
    asked.push(path);
    const page = Number(/[?&]page=(\d+)/.exec(path)[1]);
    return { total_commits: 260, commits: all.slice((page - 1) * 100, page * 100) };
  };
  const { commits, total } = compareCommits(getJson, 'main', 'head1');
  assert.equal(total, 260);
  assert.deepEqual(commits.map((c) => c.sha), all.map((c) => c.sha));
  assert.deepEqual(commits[1], { sha: 'c1', parents: ['c0'] });
  assert.deepEqual(asked, [1, 2, 3].map((n) => `compare/main...head1?per_page=100&page=${n}`));
  // A full last page stops on the count instead of asking for an empty one.
  const pages = [];
  const even = (path) => {
    const page = Number(/[?&]page=(\d+)/.exec(path)[1]);
    pages.push(page);
    return { total_commits: 200, commits: all.slice((page - 1) * 100, Math.min(page * 100, 200)) };
  };
  assert.equal(compareCommits(even, 'main', 'h').commits.length, 200);
  assert.deepEqual(pages, [1, 2]);
});

test('mergeChecks: a verdict is not checked against commits the gate did not read (legacy 1018)', () => {
  // The verdict is on an early commit; 260 commits follow it on GitHub, the list read stops at 250.
  const early = 'eeeeeee1';
  const read = [{ sha: early, parents: ['p0'] }, ...Array.from({ length: 249 }, (_, k) => ({ sha: `m${k}`, parents: [`x${k}`, `main${k}`] }))];
  const short = merge({ pr: pr({ commits: 260 }), commits: read, comments: [verdict('kernel', early)] });
  assert.deepEqual(failed(short), ['reviews']);
  assert.match(short.find((c) => c.name === 'reviews').detail, /read 250 of the pull request's 260 commits/);
  // The same list read whole passes: every commit after the verdict merges main in.
  assert.deepEqual(failed(merge({ pr: pr({ commits: 250 }), commits: read, comments: [verdict('kernel', early)] })), []);
});

test('baseMergeTester: asks for each compare once, and answers a commit once, across seats (legacy 1019)', () => {
  const files = (...names) => ({ files: names.map((filename) => ({ filename })) });
  const table = { 'p...m': files('a.ts'), 'p...main1': files('a.ts'), 'main1...m': files('mine.ts'), 'main1...p': files('mine.ts') };
  const asked = [];
  const compare = (a, b) => {
    asked.push(`${a}...${b}`);
    return a === 'main' ? { ahead_by: 0 } : table[`${a}...${b}`];
  };
  const isBaseMerge = baseMergeTester(compare, 'main');
  const commits = [{ sha: 'v', parents: ['p0'] }, { sha: 'm', parents: ['p', 'main1'] }];
  // Three seats passed `v`: each checks the merge after it.
  for (let seat = 0; seat < 3; seat++) assert.equal(verdictCovers('v', commits, isBaseMerge), true);
  assert.deepEqual(asked, ['main...main1', 'p...m', 'p...main1', 'main1...m', 'main1...p']);
  // A second merge onto the same second parent asks only what is new to it.
  table['q...n'] = files('a.ts');
  table['q...main1'] = files('a.ts');
  table['main1...n'] = files('b.ts');
  table['main1...q'] = files('b.ts');
  assert.equal(isBaseMerge({ sha: 'n', parents: ['q', 'main1'] }), true);
  assert.deepEqual(asked.slice(5), ['q...n', 'q...main1', 'main1...n', 'main1...q']);
});

test('only: the named checks, and a name that is none of them is an error', () => {
  const checks = merge({ runs: [], comments: [] });
  assert.deepEqual(only(checks, ['reviews', 'steward-only']).map((c) => c.name), ['reviews', 'steward-only']);
  assert.throws(() => only(checks, ['reviews', 'steward']), /no check is named steward/);
  assert.throws(() => only(checks, ['']), /no check is named/); // `--only` with nothing after it is not "all passed"
});

const REVIEWS = ['reviews', 'steward-only'];
const status = (over = {}) => statusOf(over.pr ?? pr(), only(merge(over), REVIEWS));

test('statusOf: success only when every seat passed, or none is needed', () => {
  assert.deepEqual(status(), { state: 'success', description: 'R1: kernel; hot docs untouched' });
  assert.deepEqual(status({ files: ['docs/a.md'], comments: [] }), { state: 'success', description: 'R0: no seat required; hot docs untouched' });
  // Red CI and a branch behind main are not this status's business.
  assert.equal(status({ runs: [], behindBy: 3 }).state, 'success');
});

test('statusOf: pending while a seat has not answered, failure when an answer does not let it through', () => {
  const both = { files: ['packages/kernel/src/redaction/a.ts'] };
  assert.deepEqual(status({ comments: [] }), { state: 'pending', description: 'kernel: no verdict' });
  assert.equal(status({ comments: [verdict('kernel', undefined, undefined, 'COLLABORATOR')] }).state, 'pending');
  assert.deepEqual(status({ ...both, comments: [verdict('kernel')] }), { state: 'pending', description: 'credentials: no verdict' });
  assert.deepEqual(status({ ...both, comments: [verdict('kernel', undefined, 'block')] }), { state: 'failure', description: 'kernel: block; credentials: no verdict' });
  assert.match(status({ comments: [verdict('kernel', '1111111')] }).description, /^kernel: passed 1111111, but the head abcdef12 has later changes$/);
  assert.equal(status({ comments: [verdict('kernel', '1111111')] }).state, 'failure');
  // A line that cannot be read is an answer that does not count, not a seat that has not answered.
  assert.equal(status({ comments: [{ body: '<!-- review-verdict seat=kernel head=abcdef12 verdict=ok -->', association: 'OWNER' }] }).state, 'failure');
  assert.equal(status({ files: ['docs/STATUS.md'] }).state, 'failure');
  assert.deepEqual(status({ pr: pr({ draft: true }) }), { state: 'pending', description: 'draft' });
});

test('statusOf: every seat that has not passed is named within the 140 characters GitHub takes', () => {
  const long = (seat) => `${seat}: ${'why '.repeat(60)}`;
  const { description } = statusOf(pr(), [{ name: 'reviews', ok: false, problems: ['host-ci', 'docs', 'ux'].map(long), detail: '' }]);
  assert.ok(description.length <= 140, String(description.length));
  for (const seat of ['host-ci', 'docs', 'ux']) assert.ok(description.includes(`${seat}: why`), description);
  const many = statusOf(pr(), [{ name: 'reviews', ok: false, problems: Array.from({ length: 40 }, () => long('kernel')), detail: '' }]);
  assert.equal(many.description.length, 140);
});

test('isRecordPull: the steward’s title, and nothing but docs/ and CLAUDE.md', () => {
  const titled = (title, ...files) => isRecordPull({ title }, files);
  assert.equal(titled('docs(status): record v0.76.0', 'docs/STATUS.md', 'docs/state/stage.json'), true);
  assert.equal(titled('docs(status): the merges, and a decision', 'docs/STATUS.md', 'CLAUDE.md'), true); // #1945
  assert.equal(titled('docs: record the merges', 'docs/STATUS.md'), false);
  assert.equal(titled('docs(status): x', 'docs/STATUS.md', 'packages/web/CLAUDE.md'), false);
  assert.equal(titled('docs(status): and a feature', 'docs/STATUS.md', 'packages/kernel/src/a.ts'), false);
});

test('isVersionOnly: release-please’s own pull request, as long as it only ships a version', () => {
  const release = { user: { login: 'github-actions[bot]' }, head: { ref: 'release-please--branches--main' } };
  const version = '@@ -1,6 +1,6 @@\n {\n   "name": "nexttime-ai",\n-  "version": "0.76.0",\n+  "version": "0.77.0",\n   "private": true,';
  const files = [{ filename: 'CHANGELOG.md' }, { filename: 'package.json', patch: version }];
  assert.equal(isVersionOnly(release, files), true);
  assert.equal(isVersionOnly(release, [...files, { filename: 'scripts/pr-gate.mjs' }]), false);
  assert.equal(isVersionOnly(release, [{ filename: 'CHANGELOG.md', previous_filename: 'scripts/pr-gate.mjs' }]), false);
  assert.equal(isVersionOnly(release, []), false);
  assert.equal(isVersionOnly({ ...release, user: { login: 'somebody' } }, files), false); // a fork can take the branch name
  // Anything else in package.json is not a version, and neither is a change GitHub does not show.
  assert.equal(isVersionOnly(release, [{ filename: 'package.json', patch: `${version}\n+  "scripts": { "test": "true" },` }]), false);
  assert.equal(isVersionOnly(release, [{ filename: 'package.json' }]), false);
});

/**
 * Runs `pr-gate.mjs merge 7 <args>` with a `gh` that answers from `answers` (endpoint without its
 * query, to JSON or raw text) and fails on anything else. Returns the exit code, its output, what
 * it posted, and every endpoint it read.
 */
function runMerge(args, answers) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-gate-'));
  try {
    writeFileSync(join(dir, 'answers.json'), JSON.stringify(answers));
    writeFileSync(
      join(dir, 'gh'),
      `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const endpoint = args.find((a) => a.startsWith('repos/'));
if (args.includes('POST')) {
  const fields = args.filter((_, i) => args[i - 1] === '-f').map((f) => [f.slice(0, f.indexOf('=')), f.slice(f.indexOf('=') + 1)]);
  writeFileSync(${JSON.stringify(join(dir, 'posted.json'))}, JSON.stringify({ endpoint, ...Object.fromEntries(fields) }));
  process.exit(0);
}
appendFileSync(${JSON.stringify(join(dir, 'read.txt'))}, endpoint + '\\n');
const answer = JSON.parse(readFileSync(${JSON.stringify(join(dir, 'answers.json'))}, 'utf8'))[endpoint.split('?')[0]];
if (answer === undefined) { console.error('gh: Server Error (HTTP 502)'); process.exit(1); }
process.stdout.write(typeof answer === 'string' ? answer : JSON.stringify(answer));
`,
      { mode: 0o755 },
    );
    const { status: code, stdout, stderr } = spawnSync('node', [join(REPO_ROOT, 'scripts/pr-gate.mjs'), 'merge', '7', ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '9' },
    });
    const posted = existsSync(join(dir, 'posted.json')) ? JSON.parse(readFileSync(join(dir, 'posted.json'), 'utf8')) : undefined;
    return { code, stdout, stderr, posted, read: existsSync(join(dir, 'read.txt')) ? readFileSync(join(dir, 'read.txt'), 'utf8').split('\n') : [] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
// The checks review-gate.yml names.
const STATUS_CHECKS = 'reviews,steward-only,handoff,public-text';
const writeStatus = (answers) => runMerge(['--only', STATUS_CHECKS, '--status', 'review-gate'], answers);
const PULL = pr({ number: 7, commits: 1, changed_files: 1, base: { ref: 'main', sha: 'ba5e', repo: { default_branch: 'main' } }, user: { login: 'o' } });
const comment = (body, association = 'OWNER') => ({ created_at: '2026-12-26T00:00:00Z', body, author_association: association });
const ANSWERS = {
  'repos/o/r/pulls/7': PULL,
  'repos/o/r/pulls/7/files': [{ filename: 'packages/kernel/src/a.ts' }],
  'repos/o/r/pulls/7/reviews': [],
  [`repos/o/r/compare/ba5e...${HEAD}`]: { total_commits: 1, commits: [{ sha: HEAD, parents: [{ sha: 'ba5e' }] }] },
  'repos/o/r/issues/7/comments': [comment(line('kernel'))],
  'repos/o/r/issues/7/events': [],
  'repos/o/r/issues/7/labels': [],
  [`repos/o/r/contents/${REVIEW_MAP}`]: JSON.stringify(MAP),
  'repos/o/r/contents/docs/state/stage.json': '{"inputs":[],"lanes":[]}',
};

test('--status: writes what the seats said on the head it judged, without reading check runs', () => {
  const { code, posted, read, stderr } = writeStatus(ANSWERS);
  assert.equal(code, 0, stderr);
  assert.deepEqual(posted, {
    endpoint: `repos/o/r/statuses/${HEAD}`,
    state: 'success',
    context: 'review-gate',
    description: 'R1: kernel; hot docs untouched; the body says what to record; no internal address in the title or body',
    target_url: 'https://github.com/o/r/actions/runs/9',
  });
  // Its token may not read them, and its own run is one of them.
  assert.deepEqual(read.filter((endpoint) => endpoint.includes('check-runs')), []);
  assert.equal(writeStatus({ ...ANSWERS, 'repos/o/r/issues/7/comments': [] }).posted.state, 'pending');
});

test('--status: a pass stands over a later commit that GitHub shows to change none of the seat\'s files', () => {
  const FIRST = '1111111111111111111111111111111111111111';
  const answers = (changed) => ({
    ...ANSWERS,
    'repos/o/r/pulls/7': { ...PULL, commits: 2, changed_files: 2 },
    'repos/o/r/pulls/7/files': [{ filename: 'packages/kernel/src/a.ts' }, { filename: 'docs/x.md' }],
    [`repos/o/r/compare/ba5e...${HEAD}`]: { total_commits: 2, commits: [{ sha: FIRST, parents: [{ sha: 'ba5e' }] }, { sha: HEAD, parents: [{ sha: FIRST }] }] },
    'repos/o/r/issues/7/comments': [comment(line('kernel', FIRST))],
    ...(changed && { [`repos/o/r/compare/${FIRST}...${HEAD}`]: { merge_base_commit: { sha: FIRST }, files: changed } }),
  });
  const docs = writeStatus(answers([{ filename: 'docs/x.md' }]));
  assert.equal(docs.code, 0, docs.stderr);
  assert.equal(docs.posted.state, 'success');
  assert.match(docs.posted.description, /^R1: kernel; kernel's pass of 1{40} stands: 1 later commit\(s\) change no file it answers for/);
  const own = writeStatus(answers([{ filename: 'docs/x.md' }, { filename: 'packages/kernel/src/a.ts' }])).posted;
  assert.deepEqual([own.state, own.description], ['failure', `kernel: passed ${FIRST}, but the head ${HEAD.slice(0, 8)} has later changes to packages/kernel/src/a.ts`]);
  // The file left the kernel in that commit: its old name is the one the seat passed.
  assert.equal(writeStatus(answers([{ filename: 'docs/a.md', previous_filename: 'packages/kernel/src/a.ts' }])).posted.state, 'failure');
  // What the commit changed cannot be read: an error, not a pass that stands.
  assert.equal(writeStatus(answers(undefined)).posted.state, 'error');
});

test('--status: what cannot be read is an error, never a pass', () => {
  for (const endpoint of ['repos/o/r/issues/7/comments', 'repos/o/r/pulls/7/files', `repos/o/r/contents/${REVIEW_MAP}`]) {
    const { [endpoint]: gone, ...rest } = ANSWERS;
    const { code, posted } = writeStatus(rest);
    assert.equal(posted?.state, 'error', endpoint);
    assert.equal(code, 0, endpoint); // the status says it; a red job would stay on the head after the next one is green
  }
  // Nor is a pull request judged by some of its files.
  const files = [{ filename: 'docs/a.md' }];
  const part = (total) => writeStatus({ ...ANSWERS, 'repos/o/r/pulls/7': { ...PULL, changed_files: total }, 'repos/o/r/pulls/7/files': files }).posted;
  assert.deepEqual([part(1).state, part(2).state], ['success', 'error']);
  // Without the pull request there is no head to write on: the run itself is red.
  const { code, posted } = writeStatus({});
  assert.deepEqual([code === 0, posted], [false, undefined]);
});

test('--status: a draft waits, a record and a release pass without a seat', () => {
  const as = (over, files) => writeStatus({ ...ANSWERS, 'repos/o/r/pulls/7': { ...PULL, changed_files: files.length, ...over }, 'repos/o/r/issues/7/comments': [], 'repos/o/r/pulls/7/files': files.map((filename) => ({ filename })) }).posted;
  assert.deepEqual([as({ draft: true }, ['docs/a.md'])].map((p) => [p.state, p.description]), [['pending', 'draft']]);
  assert.equal(as({ title: 'docs(status): record v0.76.0' }, ['docs/STATUS.md']).state, 'success');
  assert.equal(as({ title: 'docs(status): record v0.76.0' }, ['docs/STATUS.md', 'packages/kernel/src/a.ts']).state, 'failure');
  assert.equal(as({ title: 'docs: record v0.76.0' }, ['docs/STATUS.md']).state, 'failure');
  // A record that needs no seat still may not publish what the repository must not hold.
  const leaky = as({ title: 'docs(status): record v0.76.0', body: `seen on ${['10', '1', '2', '3'].join('.')}` }, ['docs/STATUS.md']);
  assert.deepEqual([leaky.state, leaky.description], ['failure', 'the body, line 1: an internal address']);
});

test('--status: a release PR may merge when it may be released, and waits for its notes', () => {
  const NOTES = '### 升级须知\n**这一版是什么**\n**已知问题**\n**回滚**';
  const release = { title: 'chore(main): release 0.80.0', body: 'release-please wrote this', user: { login: 'github-actions[bot]' }, head: { sha: HEAD, ref: 'release-please--branches--main' } };
  const as = (over, files = ['CHANGELOG.md'], more = {}) =>
    writeStatus({
      ...ANSWERS,
      'repos/o/r/pulls/7': { ...PULL, changed_files: files.length, ...release, ...over },
      'repos/o/r/issues/7/comments': [],
      'repos/o/r/pulls/7/files': files.map((filename) => ({ filename })),
      'repos/o/r/contents/docs/STATUS.md': STATUS_MD('开放'),
      [`repos/o/r/contents/${LOOP_STATE}`]: '{}',
      ...more,
    });
  // The notes go in last: until then it waits, it is not wrong.
  assert.deepEqual([as({}).posted.state, as({}).posted.description.slice(0, 20)], ['pending', 'no 「升级须知」 in the bod']);
  const ready = as({ body: NOTES });
  assert.equal(ready.posted.state, 'success', ready.stderr);
  assert.match(ready.posted.description, /^chore\(main\): release 0\.80\.0; hand-written notes are in the body; no open release blocker/);
  // It asks no seat, runs no audit and reads no check run: branch protection and `quality` hold those.
  assert.deepEqual(ready.read.filter((e) => /check-runs|compare|comments/.test(e)), []);
  assert.doesNotMatch(ready.stdout, /audit|up-to-date|checks —/);
  // An open blocker, a freeze that is not met and an internal address in the notes each stop it, notes or not.
  const blocked = { 'repos/o/r/contents/docs/STATUS.md': STATUS_MD('开放（发版前必须关闭）') };
  assert.deepEqual([as({ body: NOTES }, undefined, blocked).posted.state, as({}, undefined, blocked).posted.state], ['failure', 'failure']);
  const frozen = { [`repos/o/r/contents/${LOOP_STATE}`]: '{"release":{"freeze":{"version":"0.80.0","since":"2026-12-30","tasks":[{"id":"RS2","what":"x"}],"legacy":[]}}}' };
  assert.equal(as({ body: NOTES }, undefined, frozen).posted.state, 'failure');
  assert.equal(as({ body: `${NOTES}\nrolled back on ${['10', '1', '2', '3'].join('.')}` }).posted.state, 'failure');
  // What cannot be read has not passed.
  const { 'repos/o/r/contents/docs/STATUS.md': gone, ...unread } = { ...ANSWERS, 'repos/o/r/pulls/7': { ...PULL, ...release, body: NOTES }, 'repos/o/r/pulls/7/files': [{ filename: 'CHANGELOG.md' }], [`repos/o/r/contents/${LOOP_STATE}`]: '{}' };
  assert.equal(writeStatus(unread).posted.state, 'error');
  // A commit of anybody else's on its branch needs its seats: then it is judged as any pull request.
  const mixed = as({ body: NOTES }, ['CHANGELOG.md', 'packages/kernel/src/a.ts']).posted;
  assert.equal(mixed.state, 'failure');
  assert.match(mixed.description, /^kernel: no verdict; the body has no 「合入后/);
});

test('--status: a pull request against another branch writes none, not even on the same head', () => {
  const { code, posted, stderr } = writeStatus({ ...ANSWERS, 'repos/o/r/pulls/7': { ...PULL, base: { ...PULL.base, ref: 'claude/below' } } });
  assert.deepEqual([code, posted], [0, undefined], stderr);
});

test('merge --steward: counts the day’s records on the base, with the base’s cap', () => {
  const at = `${new Date().toISOString().slice(0, 10)}T00:00:00Z`;
  const commit = (message) => ({ commit: { message, committer: { date: at } } });
  const answers = {
    ...ANSWERS,
    'repos/o/r/pulls/7': { ...PULL, title: RECORD },
    'repos/o/r/pulls/7/files': [{ filename: 'docs/STATUS.md' }],
    [`repos/o/r/contents/${LOOP_STATE}`]: '{"cadence":{"recordBatchesPerDayMax":1}}',
    'repos/o/r/commits': [commit('fix: a\n\ndocs(status): not a subject'), commit('docs(status): b (#6)\n\nmore')],
  };
  const gate = (...args) => runMerge(['--steward', '--only', 'record-batches', ...args], answers);
  const refused = gate();
  assert.equal(refused.code, 1, refused.stderr);
  assert.match(refused.stdout, /already has 1 record commit\(s\), the cap is 1[^]*RESULT failed=record-batches/);
  assert.ok(refused.read.some((e) => e === `repos/o/r/commits?sha=main&since=${at}&per_page=100&page=1`), refused.read.join('\n'));
  const through = gate('--over-record-cap', 'blocks the release');
  assert.equal(through.code, 0, through.stderr);
  assert.match(through.stdout, /let through: blocks the release\nRESULT ok/);
  // A reason nobody wrote is not a reason.
  for (const args of [['--over-record-cap'], ['--over-record-cap', ' '], ['--over-record-cap', '--status']]) assert.equal(gate(...args).code, 2, args.join(' '));
});
