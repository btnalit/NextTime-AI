// Unit tests for scripts/pr-gate.mjs's checks, on fixtures (the command itself reads GitHub).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { RELEASE_AUDITS, baseMergeTester, bringsOnly, checkProblems, compareCommits, filesOf, countsFor, freezeProblems, gateSourceCheck, latestVerdicts, mergeChecks, releaseChecks, render, trustedBodies, verdictCovers } from './pr-gate.mjs';

const HEAD = 'abcdef1234567890abcdef1234567890abcdef12';
const MAP = {
  schema: 1,
  seats: { kernel: '内核', credentials: '凭据', ux: 'UX' },
  stewardOnly: ['docs/STATUS.md'],
  delegableSeats: ['ux'],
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
const merge = (over = {}) =>
  mergeChecks({
    pr: pr(),
    runs: GREEN,
    behindBy: 0,
    files: ['packages/kernel/src/a.ts'],
    commits: [{ sha: HEAD, parents: ['p0'] }],
    isBaseMerge: (c) => c.parents.length === 2 && c.parents[1].startsWith('main'),
    comments: [verdict('kernel')],
    map: MAP,
    steward: false,
    ...over,
  });
const failed = (checks) => checks.filter((c) => !c.ok).map((c) => c.name);

test('latestVerdicts: the last line of each seat wins', () => {
  const v = latestVerdicts([line('kernel', 'aaaaaaa', 'block'), 'no marker here', verdict('kernel', 'bbbbbbb'), line('ux', 'ccccccc'), null]);
  assert.deepEqual([...v], [
    ['kernel', { head: 'bbbbbbb', verdict: 'pass' }],
    ['ux', { head: 'ccccccc', verdict: 'pass' }],
  ]);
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

test('countsFor: the owner speaks for every seat, a collaborator only for a delegable one', () => {
  assert.equal(countsFor('credentials', { association: 'OWNER' }, ['ux']), true);
  assert.equal(countsFor('credentials', { association: 'COLLABORATOR' }, ['ux']), false);
  assert.equal(countsFor('ux', { association: 'COLLABORATOR' }, ['ux']), true);
  assert.equal(countsFor('kernel', { association: 'MEMBER' }, []), false);
  assert.equal(countsFor('kernel', 'a bare body: writer unknown', ['ux']), false);
});

test('mergeChecks: a collaborator passes ux on its own PR, never a seat that is the owner\'s', () => {
  const lane = { pr: pr({ author_association: 'COLLABORATOR' }), runs: [...GREEN, run('web-e2e')] };
  // packages/web: ux only — the console lane's own fresh-context review is enough.
  assert.deepEqual(failed(merge({ ...lane, files: ['packages/web/src/a.tsx'], comments: [verdict('ux', undefined, 'pass', 'COLLABORATOR')] })), []);
  // A redaction file wants credentials and kernel: the collaborator's own lines do not count.
  const files = ['packages/kernel/src/redaction/a.ts'];
  const own = [verdict('credentials', undefined, 'pass', 'COLLABORATOR'), verdict('kernel', undefined, 'pass', 'COLLABORATOR')];
  const checks = merge({ ...lane, files, comments: own });
  assert.deepEqual(failed(checks), ['reviews']);
  assert.match(checks.find((c) => c.name === 'reviews').detail, /credentials: no verdict by the repository owner — a collaborator's line counts only for ux/);
  assert.match(checks.find((c) => c.name === 'reviews').detail, /kernel: no verdict by the repository owner/);
  // The owner's lines pass it, and a collaborator's later block does not replace them.
  const owner = [verdict('credentials'), verdict('kernel'), verdict('kernel', undefined, 'block', 'COLLABORATOR')];
  assert.deepEqual(failed(merge({ ...lane, files, comments: owner })), []);
  // The same holds on the owner's own PR: a seat outside delegableSeats is the owner's.
  assert.deepEqual(failed(merge({ files, comments: own })), ['reviews']);
  // A map without delegableSeats delegates nothing.
  const strict = { ...MAP, delegableSeats: undefined };
  assert.deepEqual(failed(merge({ ...lane, map: strict, files: ['packages/web/src/a.tsx'], comments: [verdict('ux', undefined, 'pass', 'COLLABORATOR')] })), ['reviews']);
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
  const docs = { files: ['docs/STATUS.md'], comments: [], pr: pr({ body: '' }) };
  assert.deepEqual(failed(merge(docs)), ['steward-only']);
  assert.deepEqual(failed(merge({ ...docs, steward: true })), []);
  // --steward is the owner's merge thread: a collaborator's PR cannot be a record PR.
  const theirs = merge({ ...docs, steward: true, pr: pr({ body: '', author_association: 'COLLABORATOR' }) });
  assert.deepEqual(failed(theirs), ['steward-only']);
  assert.match(theirs.find((c) => c.name === 'steward-only').detail, /not by the repository owner/);
  assert.deepEqual(failed(merge({ files: ['docs/a.md'], comments: [], pr: pr({ body: '' }) })), []);
  assert.deepEqual(failed(merge({ pr: pr({ body: 'no section' }) })), ['handoff']);
  assert.deepEqual(failed(merge({ files: [] })), ['reviews']); // an empty change is not a pass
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
  const lane = { pr: pr({ author_association: 'COLLABORATOR' }), runs: [...GREEN, run('web-e2e')], files: ['packages/web/src/a.tsx'] };
  const ux = verdict('ux', undefined, 'pass', 'COLLABORATOR');
  assert.deepEqual(failed(merge({ ...lane, comments: [ux] })), []);
  // A label ever put on the PR (prLabels) asks for kernel here; the collaborator cannot give it.
  const raised = merge({ ...lane, comments: [ux, verdict('kernel', undefined, 'pass', 'COLLABORATOR')], labels: ['ratchet-raise'] });
  assert.deepEqual(failed(raised), ['reviews']);
  assert.match(raised.find((c) => c.name === 'reviews').detail, /kernel: no verdict by the repository owner/);
  assert.deepEqual(failed(merge({ ...lane, comments: [ux, verdict('kernel')], labels: ['ratchet-raise'] })), []);
  // Without `labels`, the PR's current labels are read.
  const current = { ...lane, pr: pr({ author_association: 'COLLABORATOR', labels: [{ name: 'ratchet-raise' }] }) };
  assert.deepEqual(failed(merge({ ...current, comments: [ux] })), ['reviews']);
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

test('filesOf: a list at the compare API\'s cap is read from git, or is not known (legacy 1203)', () => {
  const listed = (n) => ({ merge_base_commit: { sha: 'fork' }, files: Array.from({ length: n }, (_, k) => ({ filename: `f${k}.ts` })) });
  const never = () => assert.fail('GitHub had the whole list');
  assert.deepEqual(filesOf(listed(2), 'b', never), ['f0.ts', 'f1.ts']);
  assert.equal(filesOf(listed(299), 'b', never).length, 299);
  assert.deepEqual(filesOf({}, 'b', never), []);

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
