#!/usr/bin/env node
// scripts/pr-gate.mjs — the steward's pre-merge checks as one command (docs/runbooks/dev-loop.md
// §3 and docs/runbooks/release.md §1 item 4). Merging stays the steward's own step: this only reads,
// but for the one commit status that --status asks for.
//
//   node scripts/pr-gate.mjs merge <PR> [--steward [--over-record-cap "<reason>"]] [--only <check>[,<check>…]] [--status <context>]
//       open and ready · required checks green on the head · not behind main · every review
//       seat the paths require (scripts/review-route.mjs) has passed this head · the hot docs
//       are only touched by the steward (--steward) · the body says what to record · a record is
//       within the day's cap (`cadence.recordBatchesPerDayMax`, dev-loop §6). --over-record-cap lets
//       one more through for a blocker that has to be recorded before a release: its reason stays
//       in the output.
//       --only reads and reports the named checks alone. --status writes the result on the head as
//       a commit status of that name (statusOf) and exits 0 once it is written, or when the pull
//       request is not against the default branch and gets none:
//       .github/workflows/review-gate.yml does it for the seats' verdicts, on every push and verdict
//       comment. For release-please's own pull request that status is made of RELEASE_STATUS instead.
//   node scripts/pr-gate.mjs audit
//       the RELEASE_AUDITS alone, printing what they find: CI's `quality` job runs it on a release PR.
//   node scripts/pr-gate.mjs release <PR> [--skip-audit]
//       a release-please PR · required checks green · not behind main · the hand-written notes
//       are in the body · no open legacy row marked 「发版前必须关闭」 · every dependency tree that
//       ships audits clean (RELEASE_AUDITS) ·
//       when docs/state/loop.json freezes this version's prerequisites (`release.freeze`,
//       dev-loop §6), every listed task merged in the PR it names and every listed row closed
//
// A review seat passes a head by a comment or review on the pull request carrying one line:
//   <!-- review-verdict seat=<seat> head=<commit sha, 7+ hex> verdict=pass|block [ref=<token>] -->
// Only comments and reviews by the repository's owner, members and collaborators are read: the
// repository is public, and anyone can comment. Of those, only a line the owner wrote counts, for
// every seat (counted): nobody else can pass a pull request, their own included
// (docs/runbooks/dev-loop.md §2.1). All the seats post as the owner, so a verdict is bookkeeping
// against a missed review, not authentication. The latest counted line of a seat counts. It covers
// the head while every later commit of the pull request only merges the base branch in
// (isBaseMerge) or changes no file that routes to the seat (outsideSeat); any other push needs a
// new verdict of that seat. So does such a merge when the base changed, beside the pull request, a
// file the seat answers for at risk R3 (changedOnBothSides).
//
// `ref` says what the verdict was judged against: the id of an input in docs/state/stage.json (a
// design draft, a round of findings), or one of the map's `verdictRef.plain` (`dod`: the usability
// checklist only, the pull request comes from no input). A pass of a seat in `verdictRef.seats`
// posted from `verdictRef.since` on must carry one, and when the pull request claims a task of an
// input (scripts/claims.mjs) it must be that input's (refProblems). The ux seat had passed console
// pull requests against the checklist while the work came from the maintainer's design, and no
// verdict said which.
//
// Last line: `RESULT ok` or `RESULT failed=<check>[,<check>…]`. A check that was skipped
// (--skip-audit) is a failure: a skipped step is never `RESULT ok`.
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { claimsOf } from './claims.mjs';
import { loadWords, redLine } from './guards/red-line.mjs';
import { LOOP_STATE, REPO_ROOT, STATUS, compareVersions, git, isOpenRow, isRecordSubject, isReleaseBlocker, parseLegacyTable, readRepoFile, recordBatches, utcDay } from './guards/loop-ledger.mjs';
import { STAGE_STATE, queueItems } from './guards/stage-ledger.mjs';
import { REVIEW_MAP, pathsOf, prLabels, pullChanges, repoSlug, route } from './review-route.mjs';

// `redaction`: the redaction acceptance against the last release (ci.yml, redaction-boundary
// design §7), same `changes` condition as `test`, so a docs-only change skips both.
const REQUIRED_CHECKS = ['guards', 'quality', 'test', 'redaction'];
const NOTES = ['升级须知', '这一版是什么', '已知问题', '回滚'];
const HANDOFF = /合入后.*写入的状态/;
const VERDICT = /<!--\s*review-verdict\s+seat=([\w-]+)\s+head=([0-9a-f]{7,40})\s+verdict=(pass|block)(?:\s+ref=([\w.-]+))?\s*-->/g;

// A fenced block, or a code span, which does not go past a blank line or over a line that starts
// with an HTML comment (GitHub takes such a line as the comment, whatever backticks are around it).
const CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[^]*?^[ \t]*\1|(?<!`)(`+)(?!`)(?:(?!\n\s*(?:\n|<!--))[^])*?(?<!`)\2(?!`)/gm;

// Who may write a verdict line: GitHub's author_association of the comment or review.
const TRUSTED_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];

/**
 * The comments and reviews that may carry a verdict, oldest first, as `{ at, body, association }`.
 * `items` is `[{ at, body, association }]` from both lists; anything not written by the owner, a
 * member or a collaborator is dropped, whatever it says.
 */
export function trustedBodies(items) {
  return items
    .filter((c) => TRUSTED_ASSOCIATIONS.includes(c.association))
    .sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))
    .map((c) => ({ at: c.at, body: c.body, association: c.association }));
}

/** Whether a verdict line in `entry` counts: only the owner's does, not a bare body whose writer is unknown. */
export const counted = (entry) => entry?.association === 'OWNER';

/**
 * Whether what a merge commit changed is only what its second parent brought in: `changed` are
 * the files that differ between the first parent and the merge, `brought` the files the second
 * parent changed since the two parents diverged. A list nobody has whole (`undefined`, filesOf)
 * is not trusted.
 * A hand edit inside a file the base also changed (a conflict resolution) is not seen here.
 */
export function bringsOnly(changed, brought) {
  if (changed === undefined || brought === undefined) return false;
  const from = new Set(brought);
  return changed.every((f) => from.has(f));
}

/**
 * The verdict lines nobody can read, as `seat → line`: an HTML comment that starts as a review
 * verdict but is not a VERDICT (`ref=a,b`, a misspelt word, `head` before `seat`), unless a verdict
 * of that seat came after it. latestVerdicts passes over such a line, so without this a `block`
 * written wrong leaves the seat's earlier pass standing. The seat is undefined when the line does
 * not say it. Text outside an HTML comment, or in a code span or block, is talk about verdicts, not
 * one. `comments` and `counts` as in latestVerdicts.
 */
export function unreadVerdicts(comments, counts = () => true) {
  const out = new Map();
  for (const entry of comments) {
    if (!counts(entry)) continue;
    const body = (typeof entry === 'string' ? entry : entry?.body) ?? '';
    const read = new Map([...body.matchAll(VERDICT)].map((m) => [m.index, m[1]]));
    const code = [...body.matchAll(CODE)].map((m) => [m.index, m.index + m[0].length]);
    // Up to its end, or when it is not closed to the next comment or the end of the body.
    for (const { 0: text, index } of body.matchAll(/<!--\s*review[\s_-]*verdict(?:(?!<!--|-->)[^])*(?:-->)?/gi)) {
      const seat = read.get(index) ?? text.match(/\bseat[\s:=]+["']?([\w-]+)/i)?.[1].toLowerCase();
      if (read.has(index)) out.delete(seat);
      else if (!code.some(([from, to]) => from < index && index < to)) out.set(seat, text.replace(/\s+/g, ' ').slice(0, 200));
    }
  }
  return out;
}

/**
 * Every verdict line in `comments`, in the order they stand, as `{ seat, head, verdict, ref, at }`.
 * An entry is a body or `{ at, body, association }` (trustedBodies); `counts(entry)` drops one
 * whose lines do not count (counted). Without it every line counts. `ref` is there only when the
 * line has one, `at` only when the entry has one. The one place that reads a line: the gate takes
 * each seat's latest (latestVerdicts), the patrol counts how often a seat was asked (loop-health).
 */
export function verdictLines(comments, counts = () => true) {
  const out = [];
  for (const entry of comments) {
    const { at, body } = typeof entry === 'string' || entry == null ? { body: entry } : entry;
    if (!counts(entry)) continue;
    for (const m of (body ?? '').matchAll(VERDICT)) out.push({ seat: m[1], head: m[2], verdict: m[3], ...(m[4] && { ref: m[4] }), ...(at && { at }) });
  }
  return out;
}

/**
 * The latest verdict of each seat as `{ head, verdict, ref, at }`, from comments in the order they
 * were posted (verdictLines).
 */
export function latestVerdicts(comments, counts = () => true) {
  const out = new Map();
  for (const { seat, ...verdict } of verdictLines(comments, counts)) out.set(seat, verdict);
  return out;
}

/**
 * Check-run problems on a head. `runs` is `[{ name, status, conclusion }]`; a name that ran more
 * than once must be green every time. `mustSucceed` names may not be skipped.
 */
export function checkProblems(runs, required, mustSucceed = []) {
  const problems = [];
  for (const name of required) {
    const mine = runs.filter((r) => r.name === name);
    if (mine.length === 0) problems.push(`${name} has not run`);
    else if (mustSucceed.includes(name) && !mine.every((r) => r.conclusion === 'success')) {
      problems.push(`${name} is ${mine.map((r) => r.conclusion ?? r.status).join('/')}`);
    }
  }
  for (const r of runs) {
    if (r.status !== 'completed') problems.push(`${r.name} is ${r.status}`);
    else if (!['success', 'skipped', 'neutral'].includes(r.conclusion)) problems.push(`${r.name} is ${r.conclusion}`);
  }
  return [...new Set(problems)];
}

/**
 * Whether a verdict given on `verdictHead` still covers the pull request's head: it does when
 * every commit after it only merges the base branch in (the steward's update-branch before a
 * merge), or changes nothing the seat answers for (`isOutside(commit)`, outsideSeat). `commits`
 * is the pull request's own commits, oldest first: `[{ sha, parents: [sha…] }]`;
 * `isBaseMerge(commit)` says whether a commit is such a merge (main() asks GitHub through
 * baseMergeTester: two parents, the second on the base branch, and bringsOnly both ways).
 * Without `isOutside` every other commit after the verdict asks for a new one.
 */
export function verdictCovers(verdictHead, commits, isBaseMerge, isOutside = () => false) {
  const at = commits.findIndex((c) => c.sha.startsWith(verdictHead));
  return at >= 0 && commits.slice(at + 1).every((c) => isBaseMerge(c) || isOutside(c));
}

/**
 * The files of `changed` that `seat` answers for: the ones whose rule in `map` names it. A file
 * routes by its own path, so this is what the map would ask the seat about had these files come in
 * a pull request of their own.
 */
export function filesOfSeat(map, seat, changed) {
  return route(map, changed).groups.filter((g) => g.seats.includes(seat)).flatMap((g) => g.files);
}

/**
 * `isOutside` for verdictCovers: whether commit `c`, pushed after `seat` passed, leaves that pass
 * standing. It does when it is a plain commit (one parent) whose every changed file routes to
 * other seats or to none: every change to a file is still passed by each seat the file routes to,
 * at a head that has it; a seat is only not asked again about files that were never its own
 * (dev-loop §3; of 337 verdicts given again after a pass in three weeks, 144 were for such commits
 * and none turned a pass into a block). `changedBy(c)` lists what `c` changed, with the old name of
 * a renamed file, or undefined when nobody has the list whole; `always` are the seats a label asks
 * for whatever the files are (labelSeats), which look at every head. A merge is never outside: a
 * clean one of the base is isBaseMerge's, and what any other one changed by hand is not known.
 */
export function outsideSeat({ seat, map, changedBy, always = [] }) {
  return (c) => {
    if (c.parents.length !== 1 || always.includes(seat)) return false;
    const changed = changedBy(c);
    return changed !== undefined && filesOfSeat(map, seat, changed).length === 0;
  };
}

/**
 * What the plain commit `c` changed, for outsideSeat: the files that differ from its parent, and
 * for a renamed file its old name too, which may be the one a seat answers for. `compare` and
 * `runGit` as in baseSide; undefined when the list may be cut short (filesOf).
 */
export function changedBy(compare, { sha, parents: [parent] }, runGit) {
  const r = compare(parent, sha);
  const files = filesOf(r, sha, runGit);
  return files && [...new Set([...files, ...(r.files ?? []).flatMap((f) => (f.previous_filename ? [f.previous_filename] : []))])];
}

const CI = '.github/workflows/ci.yml';
const TEST_FILE = 'scripts/[\\w./-]+\\.test\\.mjs';
// A line that registers one more check: a step's name, a command that only runs test files or a
// guard, one more test file for such a command, or the blank line between two steps.
const ONE_MORE_CHECK = new RegExp(`^\\s*(?:- name: \\S.*|run: node --test(?: ${TEST_FILE})+|${TEST_FILE}|run: node scripts/guards/[\\w-]+\\.mjs)?$`);
// A step's name replaced by another, the rest of the step untouched: no job reads it.
const RENAMED_STEP = /^-( *)- name: \S.*\n\+\1- name: \S.*$/gm;

/**
 * Whether `patch`, one side's change to ci.yml, only adds such lines, renames steps or edits
 * comments. Two changes like that cannot weaken each other. Anything else can, and leaves the
 * checks green: one side puts a condition on a job, the other adds a step to it that is meant to
 * run every time.
 */
export function onlyAddsChecks(patch) {
  if (patch === undefined) return false; // GitHub leaves out a patch that is too long
  return patch
    .replace(RENAMED_STEP, '')
    .split('\n')
    .filter((l) => /^[-+]/.test(l))
    .every((l) => /^.\s*#/.test(l) || (l.startsWith('+') && ONE_MORE_CHECK.test(l.slice(1))));
}

/**
 * The files that `seat` answers for at risk R3 and that both sides changed: the pull request
 * (`files`) and the base, merged in after the seat's verdict on `verdictHead`. Each of the two
 * changes was reviewed, the file they make together was not: one may add a check and the other a
 * way around it, and the text still merges cleanly. `baseSide(commit)` says what a merge brought.
 * One `{ files, from, to }` per merge that has any. Only R3, and only the same file (dev-loop §3):
 * a seat's whole area would have asked for half of the merges to be looked at again. Every new script
 * test adds a line to ci.yml, so there two changes that only add checks (onlyAddsChecks) are not
 * asked about: `ownPatch(file)` is the pull request's change to a file, as GitHub's patch text.
 */
export function changedOnBothSides({ seat, verdictHead, commits, files, map, baseSide, ownPatch }) {
  // Since outsideSeat a plain commit may follow the verdict too; only a merge brings the base in.
  const later = commits.slice(commits.findIndex((c) => c.sha.startsWith(verdictHead)) + 1).filter((c) => c.parents.length === 2);
  return later.flatMap((c) => {
    const { files: theirs, from, to, patch } = baseSide(c);
    const both = theirs.filter((f) => files.includes(f) && !(f === CI && onlyAddsChecks(patch(f)) && onlyAddsChecks(ownPatch(f))));
    const mine = route(map, both).groups.filter((g) => g.risk === 'R3' && g.seats.includes(seat)).flatMap((g) => g.files);
    return mine.length > 0 ? [{ files: mine, from, to }] : [];
  });
}

/**
 * What the merge commit `c` brought in: the files its second parent changed since the two parents
 * diverged (filesOf), that span, and `patch(file)`, the text of one file's change.
 */
export function baseSide(compare, { parents: [mine, theirs] }, runGit) {
  const r = compare(mine, theirs);
  return {
    files: filesOf(r, theirs, runGit),
    from: r.merge_base_commit.sha,
    to: theirs,
    patch: (file) => r.files?.find((f) => f.filename === file)?.patch,
  };
}

/** `compare(a, b)`, asked for once per pair: every seat goes over the same commits (legacy 1019). */
export function once(compare) {
  const compared = new Map();
  return (a, b) => {
    const key = `${a}...${b}`;
    if (!compared.has(key)) compared.set(key, compare(a, b));
    return compared.get(key);
  };
}

/**
 * A pull request's own commits, oldest first, as `[{ sha, parents }]`, from GitHub's compare of
 * `base...head` read page by page (`getJson(path)` reads `repos/<slug>/<path>`), with the count
 * compare reports. Given the pull request's `base.sha`, the list is the one `pulls/<n>/commits`
 * gives, in the same order. Not `pulls/<n>/commits`: it stops at 250 commits (GitHub's documented cap), and
 * verdictCovers given a list cut short would pass every commit past the cut (legacy 1018). The
 * caller still compares the length with the pull request's own count and fails on a difference.
 */
export function compareCommits(getJson, base, head) {
  const all = [];
  for (let page = 1; ; page++) {
    const r = getJson(`compare/${base}...${head}?per_page=100&page=${page}`);
    const batch = r.commits ?? [];
    all.push(...batch.map((c) => ({ sha: c.sha, parents: c.parents.map((p) => p.sha) })));
    if (batch.length < 100 || all.length >= r.total_commits) return { commits: all, total: r.total_commits };
  }
}

// This script and what it imports: a gate run from a PR branch would be the PR's own gate.
export const GATE_SOURCES = [
  'scripts/pr-gate.mjs',
  'scripts/review-route.mjs',
  'scripts/claims.mjs',
  'scripts/guards/loop-ledger.mjs',
  'scripts/guards/stage-ledger.mjs',
  'scripts/guards/staging-paths.mjs',
  'scripts/guards/red-line.mjs',
];

/**
 * Whether the running gate is the base branch's: `drift` lists the GATE_SOURCES whose local copy
 * differs from the base's. GitHub runs only its verdicts (review-gate.yml), so whoever merges runs
 * the rest — from a checkout of the latest base, not from the pull request's branch (dev-loop §3).
 */
export function gateSourceCheck(drift, baseRef) {
  return check(
    'gate-source',
    drift.length > 0 ? [`${drift.join(', ')} differ from ${baseRef}: run the gate from a checkout of the latest ${baseRef} (git fetch origin ${baseRef} && git checkout --detach origin/${baseRef})`] : [],
    `the gate is ${baseRef}'s`,
  );
}

/** The most files GitHub's compare lists, whatever the page (its documented cap). */
const COMPARE_FILES = 300;

/**
 * The files of `r`, GitHub's compare of something with `b`, or `undefined` when the answer has no
 * list, or the list may be cut and git cannot complete it. Main merged into a branch that waited half a day brought 348 files:
 * the gate could not tell, and both seats wrote their verdict again on a merge that held nothing of
 * the author's (#1912, legacy 1203). `runGit(args)` is loop-ledger's `git`, undefined when a command fails.
 * The span starts at GitHub's own merge base, so a shallow checkout cannot pick another; without
 * rename detection a renamed file is listed under both names.
 */
export function filesOf(r, b, runGit) {
  // An answer without the list is not one that lists nothing: outsideSeat would let a pass stand over it.
  if (!Array.isArray(r.files)) return undefined;
  const listed = r.files.map((f) => f.filename);
  if (listed.length < COMPARE_FILES) return listed;
  const from = r.merge_base_commit.sha;
  const diff = () => runGit(['diff', '--name-only', '--no-renames', '-z', from, b]);
  // The gate runs from a checkout of main, which need not have the branch's commits.
  const out = diff() ?? (runGit(['fetch', '--quiet', '--no-tags', 'origin', from, b]) === undefined ? undefined : diff());
  return out?.split('\0').filter((name) => name !== '');
}

/**
 * `isBaseMerge` for verdictCovers, given `compare(a, b)` (GitHub's compare of a...b) and the base
 * branch: a commit with two parents whose second is on the base, that changes only what the
 * second brought in, and whose result differs from the second only in files the branch itself
 * changed (bringsOnly both ways). The second half catches a merge that drops what the base brought
 * in files the branch never touched (`-s ours`): it changes no file, so the first half passes it,
 * yet squashing the pull request would then revert the base's work (legacy 1013). A stack's
 * recorded merge of a squashed lower layer still passes: the base differs from it only in the
 * upper layer's own files. Not seen, by either half: how a conflict was resolved. A conflicted file
 * is one the branch changed too, so keeping the branch's side of it passes; dev-loop §3 has the
 * seats re-verdict a merge that resolved conflicts. Shared with the patrol's audit of merged PRs
 * (loop-health). `runGit` completes a list that GitHub cut (filesOf); without it such a merge is not one.
 */
export function baseMergeTester(compare, baseRef, runGit = () => undefined) {
  // verdictCovers runs once per seat over the same commits, and a stack's merges share their
  // second parents: each compare and each commit's answer is asked for once (legacy 1019).
  const cached = once(compare);
  const answers = new Map();
  const test = (c) => {
    if (c.parents.length !== 2) return false;
    const [mine, theirs] = c.parents;
    if (cached(baseRef, theirs).ahead_by !== 0) return false;
    const names = (a, b) => filesOf(cached(a, b), b, runGit);
    return bringsOnly(names(mine, c.sha), names(mine, theirs)) && bringsOnly(names(theirs, c.sha), names(theirs, mine));
  };
  return (c) => {
    const key = `${c.sha} ${c.parents.join(' ')}`;
    if (!answers.has(key)) answers.set(key, test(c));
    return answers.get(key);
  };
}

const check = (name, problems, pass) => ({ name, ok: problems.length === 0, problems, detail: problems.length === 0 ? pass : problems.join('; ') });

/**
 * The pull request's title and body against the public repository's red line (scripts/guards/red-line.mjs):
 * internal addresses, and the private `words` where this run was given the list. The `guards` job reads
 * what the commits add and say; the title and body change without a push, so they are read here, on
 * every edit (review-gate.yml).
 */
function publicText(pr, words) {
  const found = redLine(
    [
      { where: 'the title', text: pr.title ?? '', kind: 'text' },
      { where: 'the body', text: pr.body ?? '', kind: 'text' },
    ],
    words,
  );
  return check('public-text', found, `title and body clean (${words.length > 0 ? `addresses, ${words.length} private words` : 'addresses only: no word list'})`);
}

function commonChecks(pr, runs, behindBy, required, mustSucceed) {
  return [
    check('open', pr.state === 'open' && !pr.merged ? [] : [`pull request is ${pr.merged ? 'merged' : pr.state}`], 'open'),
    check('checks', checkProblems(runs, required, mustSucceed), `${runs.length} check runs green on ${pr.head.sha.slice(0, 8)}`),
    check('up-to-date', behindBy === 0 ? [] : [`${behindBy} commit(s) behind ${pr.base.ref}`], `not behind ${pr.base.ref}`),
  ];
}

/**
 * What is wrong with what `seat`'s passing `verdict` (latestVerdicts) says it was judged against,
 * as printable lines. `rule` is the map's `verdictRef`; `stage` is the base's docs/state/stage.json,
 * or undefined when it has none. A verdict from before `rule.since` is not asked; one whose time is
 * unknown is.
 */
export function refProblems({ seat, verdict: { ref, at }, rule, stage, pr }) {
  if (!rule?.seats.includes(seat) || Date.parse(at) < Date.parse(rule.since)) return [];
  const inputs = stage?.inputs ?? [];
  const problems = [];
  const plain = rule.plain.map((p) => `ref=${p}`);
  if (ref === undefined) {
    problems.push(`${seat}: the verdict does not say what it was judged against — add ${[`ref=<input id> (${STAGE_STATE} inputs)`, ...plain].join(' or ')} (dev-loop §3)`);
  } else if (!rule.plain.includes(ref) && !inputs.some((i) => i.id === ref)) {
    problems.push(
      stage === undefined
        ? `${seat}: ref=${ref} cannot be looked up: ${pr.base.ref} has no ${STAGE_STATE} to look inputs up in, so only ${plain.join(' or ')} is accepted`
        : `${seat}: ref=${ref} is not an input of ${STAGE_STATE} on ${pr.base.ref}: use ${[...inputs.map((i) => `ref=${i.id}`), ...plain].join(' or ')}`,
    );
  }
  // An item can be in several inputs, and a pull request can claim several items: the verdict
  // names one of the inputs they come from.
  const claimed = claimsOf(pr, queueItems(stage));
  const from = inputs.filter((i) => i.tasks?.some((t) => claimed.includes(t)));
  if (from.length > 0 && !from.some((i) => i.id === ref)) {
    const items = claimed.filter((t) => from.some((i) => i.tasks.includes(t)));
    problems.push(
      `${seat}: this pull request claims ${items.join(', ')}, which comes from input ${from.map((i) => i.id).join(' or ')}: the verdict must be judged against it (${from.map((i) => `ref=${i.id}`).join(' or ')})`,
    );
  }
  return problems;
}

/**
 * Whether one more record commit may land today, as `{ problems, detail }`. `commits` are the base's
 * commits of today at least (`[{ at, subject }]`), counted as the patrol counts them (recordBatches);
 * `max` is `cadence.recordBatchesPerDayMax` of the base's docs/state/loop.json. `overCap` is why this
 * record cannot wait for tomorrow's batch; the detail says it, so it stays in the gate's output.
 */
function recordProblems({ commits, now, max, overCap }) {
  if (!Number.isInteger(max)) return { problems: [`${LOOP_STATE} has no cadence.recordBatchesPerDayMax`], detail: '' };
  const [{ day, count }] = recordBatches(commits, now);
  if (count < max) return { problems: [], detail: `${day} (UTC) has ${count} record commit(s), the cap is ${max}` };
  const full = `${day} (UTC) already has ${count} record commit(s), the cap is ${max}`;
  if (overCap !== undefined) return { problems: [], detail: `${full}; let through: ${overCap}` };
  return { problems: [`${full}: 攒到明天这批 (dev-loop §6); a blocker that has to be recorded before a release goes through with --over-record-cap "<reason>"`], detail: '' };
}

/**
 * What to tell a seat whose pass no longer covers the head, after "has later changes": the files of
 * its own that the commits since changed, so that it looks at those and not at the whole pull
 * request again. Empty when that is not the reason, or cannot be said: a merge that is not a clean
 * one of the base, a list nobody has whole, a seat a label asks for.
 */
function laterChanges({ seat, verdictHead, commits, isBaseMerge, changedBy, map, always }) {
  const at = commits.findIndex((c) => c.sha.startsWith(verdictHead));
  if (at < 0 || always.includes(seat)) return '';
  const later = commits.slice(at + 1).filter((c) => !isBaseMerge(c));
  if (later.some((c) => c.parents.length !== 1)) return '';
  const lists = later.map((c) => changedBy(c));
  if (lists.includes(undefined)) return '';
  const own = [...new Set(lists.flatMap((changed) => filesOfSeat(map, seat, changed)))];
  return own.length > 0 ? ` to ${own.slice(0, 5).join(', ')}${own.length > 5 ? ` and ${own.length - 5} more` : ''}` : '';
}

/**
 * Merge checks. `input`: { pr, runs, behindBy, files, commits, isBaseMerge, baseSide, changedBy,
 * ownPatch, comments, map, stage, steward, records, labels }. `records` is what recordProblems
 * reads, asked only of the steward's records. `labels` are the labels the PR has or ever had
 * (prLabels); without it, its current ones. `stage` is the base's docs/state/stage.json, undefined
 * when it has none. `changedBy(commit)` lists what a plain commit changed (changedBy); without it
 * no list is known, and every commit after a verdict asks for a new one.
 */
export function mergeChecks({ pr, runs, behindBy, files, commits, isBaseMerge, baseSide, changedBy = () => undefined, ownPatch, comments, map, stage, steward, records, labels, words = [] }) {
  const routed = route(map, files, labels ?? (pr.labels ?? []).map((l) => l.name));
  const needsUx = routed.seats.includes('ux');
  const checks = commonChecks(pr, runs, behindBy, needsUx ? [...REQUIRED_CHECKS, 'web-e2e'] : REQUIRED_CHECKS, needsUx ? ['web-e2e'] : []);
  checks.splice(1, 0, check('ready', pr.draft ? ['still a draft: the author marks it ready'] : [], 'not a draft'));

  const verdicts = latestVerdicts(comments, counted);
  const uncounted = latestVerdicts(comments);
  const missing = [];
  const waiting = []; // those of `missing` whose seat has not answered: nothing is wrong yet (statusOf)
  const standing = []; // passes of an earlier head that still count, and why: the gate's output is the record of it
  // Every verdict is checked against the commits after it; one the gate did not read is never
  // passed by default.
  const unread = typeof pr.commits === 'number' && commits.length !== pr.commits;
  for (const seat of routed.seats) {
    const v = verdicts.get(seat);
    if (!v) {
      const line = uncounted.has(seat) ? 'no verdict by the repository owner — a line somebody else wrote does not count (dev-loop §2.1)' : 'no verdict';
      waiting.push(`${seat}: ${line}`);
      missing.push(`${seat}: ${line}`);
    } else if (v.verdict !== 'pass') missing.push(`${seat}: ${v.verdict}`);
    else if (unread) missing.push(`${seat}: the gate read ${commits.length} of the pull request's ${pr.commits} commits, so it cannot check what came after ${v.head}`);
    else if (!verdictCovers(v.head, commits, isBaseMerge, outsideSeat({ seat, map, changedBy, always: routed.labelSeats }))) {
      missing.push(`${seat}: passed ${v.head}, but the head ${pr.head.sha.slice(0, 8)} has later changes${laterChanges({ seat, verdictHead: v.head, commits, isBaseMerge, changedBy, map, always: routed.labelSeats })}`);
    } else {
      const plain = commits.slice(commits.findIndex((c) => c.sha.startsWith(v.head)) + 1).filter((c) => c.parents.length === 1);
      if (plain.length > 0) standing.push(`${seat}'s pass of ${v.head} stands: ${plain.length} later commit(s) change no file it answers for`);
      for (const both of changedOnBothSides({ seat, verdictHead: v.head, commits, files, map, baseSide, ownPatch })) {
        missing.push(`${seat}: ${pr.base.ref} changed ${both.files.join(', ')} after your pass (commits ${both.from.slice(0, 8)}..${both.to.slice(0, 8)}) — look at the merged file and give a verdict on ${pr.head.sha.slice(0, 8)}`);
      }
      missing.push(...refProblems({ seat, verdict: v, rule: map.verdictRef, stage, pr }));
    }
  }
  for (const [seat, line] of unreadVerdicts(comments, counted)) {
    if (seat === undefined) missing.push(`a verdict line that names no seat: ${line} — correct the comment`);
    else if (routed.seats.includes(seat) || map.seats[seat] === undefined) missing.push(`${seat}: its last verdict line cannot be read, so it does not count: ${line} (dev-loop §3; one ref, no other words) — write it again`);
  }
  // A seat that does not exist speaks for nobody, whether its line can be read or not.
  for (const [seat, { verdict }] of verdicts) {
    if (map.seats[seat] === undefined) missing.push(`${seat}: a verdict (${verdict}) for a seat that ${REVIEW_MAP} does not have — correct the comment`);
  }
  if (routed.risk === undefined) missing.push('no changed files');
  checks.push({ ...check('reviews', missing, [`${routed.risk}: ${routed.seats.join(', ') || 'no seat required'}`, ...standing].join('; ')), waiting });

  const stewardProblems = [];
  if (routed.stewardOnly.length > 0 && !steward) stewardProblems.push(`touches ${routed.stewardOnly.join(', ')} — only the steward's record PR does (--steward)`);
  // The steward writes as the owner: somebody else's pull request is never its record PR.
  if (steward && pr.author_association !== 'OWNER') stewardProblems.push(`--steward: this pull request is not by the repository owner — only the merge thread writes record PRs (dev-loop §2.1)`);
  if (steward && !isRecordSubject(pr.title)) stewardProblems.push('--steward: a record PR is titled `docs(status): …` — under another title nothing counts it as a record (dev-loop §3)');
  checks.push(check('steward-only', stewardProblems, routed.stewardOnly.length > 0 ? 'steward record PR' : 'hot docs untouched'));
  const record = steward || isRecordSubject(pr.title) ? recordProblems(records) : { problems: [], detail: 'not a record PR' };
  checks.push(check('record-batches', record.problems, record.detail));
  const needsHandoff = !steward && routed.risk !== 'R0';
  checks.push(
    check(
      'handoff',
      needsHandoff && !HANDOFF.test(pr.body ?? '') ? ['the body has no 「合入后由合并线程写入的状态」 section'] : [],
      needsHandoff ? 'the body says what to record' : 'not needed',
    ),
  );
  checks.push(publicText(pr, words));
  return checks;
}

/**
 * The release freeze (`release.freeze` in the base's docs/state/loop.json, dev-loop §6) against the
 * version a release PR ships: `{ problems, detail }`. `merged` maps a PR number to whether it is
 * merged. A freeze for a later version does not apply; one for an earlier version is a freeze
 * nobody cleared after that release, or a version that moved, and stops the release either way.
 */
export function freezeProblems({ freeze, version, merged = new Map(), rows = [] }) {
  if (!freeze) return { problems: [], detail: 'no release freeze' };
  if (!version) return { problems: [], detail: 'not a release version (see release-pr)' };
  const order = compareVersions(freeze.version, version);
  if (order > 0) return { problems: [], detail: `the freeze is for ${freeze.version}, not ${version}` };
  if (order < 0) {
    return {
      problems: [`${LOOP_STATE} still freezes ${freeze.version} (since ${freeze.since}), but this release is ${version}: clear release.freeze after its release, or move it to this version (dev-loop §6)`],
      detail: '',
    };
  }
  const problems = [];
  for (const t of freeze.tasks) {
    if (t.mergedIn === null) problems.push(`${t.id} is not merged yet (release.freeze.tasks[].mergedIn): ${t.what}`);
    else if (merged.get(t.mergedIn) !== true) problems.push(`${t.id}: #${t.mergedIn} is not a merged pull request`);
  }
  const open = new Set(rows.filter(isOpenRow).map((r) => r.id));
  for (const id of freeze.legacy.filter((id) => open.has(id))) problems.push(`legacy ${id} is listed in the freeze and still open`);
  const legacy = freeze.legacy.length > 0 ? `; legacy ${freeze.legacy.join(', ')} closed` : '';
  return { problems, detail: `${freeze.version} prerequisites: ${freeze.tasks.map((t) => `${t.id} #${t.mergedIn}`).join(', ')}${legacy}` };
}

/**
 * The dependency trees a release ships, each with the audit that reads it: the pnpm workspace, and
 * the pi CLI's own npm lockfile, which `npm ci` installs into the worker-runtime image
 * (docs/runbooks/pi-upgrade.md §3). `pnpm audit` never reads the second, and the Dependabot alerts
 * API, which does, answers threads 403 (a moderate semver alert on it, 2026-12-17). Every npm lockfile
 * in the repository is listed here (pr-gate.test.mjs holds that).
 */
export const RELEASE_AUDITS = [
  { dir: '.', command: ['pnpm', 'audit', '--audit-level', 'high'] },
  { dir: 'deploy/worker-runtime/pi', command: ['npm', 'audit', '--package-lock-only', '--audit-level', 'high'] },
];

/** `show` lets the audits print: CI's `quality` runs them on a release PR (`pr-gate.mjs audit`), and its log is where the advisory is read. */
function runReleaseAudits({ show = false } = {}) {
  const failed = RELEASE_AUDITS.flatMap(({ dir, command: [cmd, ...args] }) => {
    const run = spawnSync(cmd, args, { cwd: join(REPO_ROOT, dir), encoding: 'utf8', ...(show && { stdio: 'inherit' }) });
    return run.status === 0 ? [] : [`${[cmd, ...args].join(' ')} in ${dir} exited ${run.status ?? run.error?.message}`];
  });
  return { ok: failed.length === 0, detail: failed.join('; ') };
}

/**
 * Of the release checks, the ones the `review-gate` status of a release PR is made of. What is left
 * out GitHub holds itself once the status is required: the required checks and "not behind" by branch
 * protection, the audits by the `quality` job, which runs them on a release PR (ci.yml).
 */
export const RELEASE_STATUS = ['release-pr', 'notes', 'blockers', 'freeze', 'public-text'];

/** Release checks. `input`: { pr, runs, behindBy, statusMd, audit, freeze?, merged?, words? }. */
export function releaseChecks({ pr, runs, behindBy, statusMd, audit, freeze, merged, words = [] }) {
  const isRelease = /^chore\(main\): release \d+\.\d+\.\d+$/.test(pr.title) && pr.head.ref.startsWith('release-please--');
  const checks = [
    check('release-pr', isRelease ? [] : [`"${pr.title}" on ${pr.head.ref} is not a release-please PR`], pr.title),
    ...commonChecks(pr, runs, behindBy, REQUIRED_CHECKS, REQUIRED_CHECKS),
  ];
  const absent = NOTES.filter((n) => !(pr.body ?? '').includes(n));
  // Waiting, not wrong: the notes go in last, right before the merge (release.md §2), and until then the status is pending.
  const noNotes = absent.map((n) => `no 「${n}」 in the body`);
  checks.push({ ...check('notes', noNotes, 'hand-written notes are in the body'), waiting: noNotes });
  const rows = parseLegacyTable(statusMd);
  const blockers = rows.filter(isReleaseBlocker).map((r) => r.id);
  checks.push(check('blockers', blockers.length > 0 ? [`open legacy marked 「发版前必须关闭」: ${blockers.join(', ')}`] : [], 'no open release blocker'));
  const version = isRelease ? /release (\d+\.\d+\.\d+)$/.exec(pr.title)[1] : undefined;
  const frozen = freezeProblems({ freeze, version, merged, rows });
  checks.push(check('freeze', frozen.problems, frozen.detail));
  checks.push(check('audit', audit.ok ? [] : [audit.detail], 'pnpm audit and the pi runtime\'s npm audit: no high or critical advisory'));
  checks.push(publicText(pr, words));
  return checks;
}

/** Of `checks`, the ones named; a name that is none of them throws, so a typo cannot pass by checking nothing. */
export function only(checks, names) {
  const unknown = names.filter((name) => !checks.some((c) => c.name === name));
  if (unknown.length > 0) throw new Error(`--only: no check is named ${unknown.join(', ')}`);
  return checks.filter((c) => names.includes(c.name));
}

/**
 * Whether a pull request of `files` is one of the steward's records: a workflow has nobody to say
 * --steward. The patrol and the stall alarm know a record commit by the same title; one that changes
 * anything but docs/ and CLAUDE.md, where a decision may belong too (#1945), is not a record whatever
 * its title says. Only the hot documents are waived: the seats its files need are asked all the same.
 */
export const isRecordPull = (pr, files) => isRecordSubject(pr.title) && files.every((f) => f.startsWith('docs/') || f === 'CLAUDE.md');

/** Whether release-please opened a pull request: nobody else writes as this bot. */
export const isReleasePull = (pr) => pr.user?.login === 'github-actions[bot]' && pr.head.ref.startsWith('release-please--');

// What release-please writes (release-please-config.json); a commit of anybody else's on its branch needs its seats.
const RELEASE_FILES = ['.release-please-manifest.json', 'CHANGELOG.md', 'package.json'];

const VERSION_LINE = /^[+-]\s*"version": "\d+\.\d+\.\d+",?$/;
const changesOnlyVersion = (patch) => patch !== undefined && patch.split('\n').every((line) => !/^[+-]/.test(line) || VERSION_LINE.test(line));

/** Whether pull request `pr` of `changes` only ships a version: no seat is asked, `pr-gate.mjs release` checks it. */
export const isVersionOnly = (pr, changes) =>
  isReleasePull(pr) &&
  changes.length > 0 &&
  pathsOf(changes).every((f) => RELEASE_FILES.includes(f)) &&
  changes.every((c) => c.filename !== 'package.json' || changesOnlyVersion(c.patch));

/** GitHub refuses a commit status whose description is longer. */
const DESCRIPTION_MAX = 140;
const cut = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * The commit status that says how `checks` stand, as `{ state, description }`: `pending` for a draft
 * and while all that is missing is a seat's answer, `failure` for anything wrong (a `block`, a pass
 * that later changes left behind). Neither lets a merge through once the status is required. Every
 * problem keeps a share of the description, so each seat that has not passed is named however long
 * the first one's reason is; the whole text is in the run's log.
 */
export function statusOf(pr, checks) {
  if (pr.draft) return { state: 'pending', description: 'draft' };
  const problems = checks.flatMap((c) => c.problems);
  if (problems.length === 0) return { state: 'success', description: cut(checks.map((c) => c.detail).join('; '), DESCRIPTION_MAX) };
  const share = Math.floor((DESCRIPTION_MAX + 2) / problems.length) - 2;
  const state = checks.every((c) => c.problems.length === (c.waiting ?? []).length) ? 'pending' : 'failure';
  return { state, description: cut(problems.map((p) => cut(p, Math.max(share, 12))).join('; '), DESCRIPTION_MAX) };
}

export function render(checks) {
  const failed = checks.filter((c) => !c.ok).map((c) => c.name);
  return [
    ...checks.map((c) => `${c.ok ? 'PASS' : 'FAIL'} ${c.name} — ${c.detail}`),
    failed.length === 0 ? 'RESULT ok' : `RESULT failed=${failed.join(',')}`,
  ].join('\n');
}

const gh = (path, accept) =>
  execFileSync('gh', ['api', ...(accept ? ['-H', `Accept: ${accept}`] : []), path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** What `read()` gives, or undefined when GitHub has no such file (404); any other failure throws. */
export function unlessMissing(read) {
  try {
    return read();
  } catch (err) {
    if (/HTTP 404/.test(err.message)) return undefined;
    throw err;
  }
}

function pages(path) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = JSON.parse(gh(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`));
    const list = Array.isArray(batch) ? batch : batch.check_runs;
    all.push(...list);
    if (list.length < 100) return all;
  }
}

/** The checks of `mode` on pull request `pr`, read from GitHub: all of them, or the ones in `names`. */
function judge({ mode, slug, pr, flags, names, overCap }) {
  const { number } = pr;
  // What only a check that nobody asked for needs is not read: the review-gate workflow's token
  // cannot read check runs.
  const wants = (name) => names === undefined || names.includes(name);
  const runs = wants('checks') ? pages(`repos/${slug}/commits/${pr.head.sha}/check-runs`) : [];
  const behindBy = wants('up-to-date') ? JSON.parse(gh(`repos/${slug}/compare/${pr.base.ref}...${pr.head.sha}`)).behind_by : 0;

  const fromBase = (file) => gh(`repos/${slug}/contents/${file}?ref=${pr.base.ref}`, 'application/vnd.github.raw');

  let checks;
  if (mode === 'merge') {
    const compare = once((a, b) => JSON.parse(gh(`repos/${slug}/compare/${a}...${b}`)));
    const stageText = unlessMissing(() => fromBase(STAGE_STATE));
    const changes = pullChanges(slug, number);
    const files = pathsOf(changes);
    const steward = flags.includes('--steward') || (flags.includes('--status') && isRecordPull(pr, files));
    const now = Date.now();
    const readRecords = wants('record-batches') && (steward || isRecordSubject(pr.title));
    checks = mergeChecks({
      pr,
      runs,
      behindBy,
      files,
      // Against `base.sha`, the base GitHub counts the PR's commits from (`pr.commits`), not the
      // branch's tip: the two lists then agree commit for commit, and a behind PR fails up-to-date.
      commits: compareCommits((path) => JSON.parse(gh(`repos/${slug}/${path}`)), pr.base.sha, pr.head.sha).commits,
      // Asked only for commits pushed after a verdict. The second parent is on the base branch
      // when the base is not behind it.
      isBaseMerge: baseMergeTester(compare, pr.base.ref, git),
      baseSide: (c) => baseSide(compare, c, git),
      changedBy: (c) => changedBy(compare, c, git),
      ownPatch: (file) => changes.find((f) => f.filename === file)?.patch,
      // A seat may answer in a comment or in a review body; the latest of either counts.
      comments: trustedBodies([
        ...pages(`repos/${slug}/issues/${number}/comments`).map((c) => ({ at: c.created_at, body: c.body, association: c.author_association })),
        ...pages(`repos/${slug}/pulls/${number}/reviews`).map((c) => ({ at: c.submitted_at, body: c.body, association: c.author_association })),
      ]),
      // The base branch's map, not the checkout's: a PR that changes the routing is
      // judged by the map it would replace (host-ci on #1684).
      map: JSON.parse(fromBase(REVIEW_MAP)),
      // The base's inputs, for the same reason: a PR cannot add the input its verdict names.
      stage: stageText === undefined ? undefined : JSON.parse(stageText),
      steward,
      records: {
        commits: readRecords
          ? pages(`repos/${slug}/commits?sha=${pr.base.ref}&since=${utcDay(now)}T00:00:00Z`).map((c) => ({ at: c.commit.committer.date, subject: c.commit.message.split('\n')[0] }))
          : [],
        now,
        max: readRecords ? JSON.parse(fromBase(LOOP_STATE)).cadence?.recordBatchesPerDayMax : undefined,
        overCap,
      },
      // A label ever put on the PR counts, so taking ratchet-raise off after CI cannot drop host-ci.
      labels: prLabels(slug, number),
      words: wants('public-text') ? loadWords().words : [],
    });
  } else {
    const audit = flags.includes('--skip-audit')
      ? { ok: false, detail: 'skipped (--skip-audit): run the RELEASE_AUDITS before merging' }
      : wants('audit')
        ? runReleaseAudits()
        : { ok: false, detail: 'not asked for' };
    // The base's freeze, like the base's legacy table: what main says this release needs.
    const freeze = JSON.parse(fromBase(LOOP_STATE)).release?.freeze;
    const merged = new Map(
      (freeze?.tasks ?? [])
        .filter((t) => Number.isInteger(t.mergedIn))
        .map((t) => [t.mergedIn, JSON.parse(gh(`repos/${slug}/pulls/${t.mergedIn}`)).merged === true]),
    );
    checks = releaseChecks({
      pr,
      runs,
      behindBy,
      statusMd: fromBase(STATUS),
      audit,
      freeze,
      merged,
      words: wants('public-text') ? loadWords().words : [],
    });
  }
  if (wants('gate-source')) {
    // A source the base does not have yet is one that differs from it.
    const drift = GATE_SOURCES.filter((f) => readRepoFile(f) !== unlessMissing(() => fromBase(f)));
    checks.unshift(gateSourceCheck(drift, pr.base.ref));
  }
  return names === undefined ? checks : only(checks, names);
}

/**
 * The commit status of pull request `pr`; `read(mode, names)` gives the checks it is made of. What
 * cannot be read has not passed. release-please's own pull request, while it only ships a version, asks
 * no seat: its status is whether it may be released (RELEASE_STATUS), so that a release without its
 * notes, over an open blocker or past a freeze cannot be merged by forgetting `pr-gate.mjs release`.
 */
function readStatus(slug, pr, read) {
  try {
    const release = isReleasePull(pr) && isVersionOnly(pr, pullChanges(slug, pr.number));
    const checks = pr.draft ? [] : release ? read('release', RELEASE_STATUS) : read();
    if (checks.length > 0) console.log(render(checks));
    return statusOf(pr, checks);
  } catch (err) {
    console.error(err);
    return { state: 'error', description: 'the pull request could not be read: see the run, and run it again' };
  }
}

function main() {
  const [mode, number, ...flags] = process.argv.slice(2);
  if (mode === 'audit' && number === undefined) {
    const audit = runReleaseAudits({ show: true });
    console.log(audit.ok ? 'RESULT ok' : `RESULT failed=audit — ${audit.detail}`);
    process.exit(audit.ok ? 0 : 1);
  }
  const value = (name) => (flags.includes(name) ? flags[flags.indexOf(name) + 1] ?? '' : undefined);
  const names = value('--only')?.split(',');
  const context = value('--status');
  const overCap = value('--over-record-cap')?.replace(/\s+/g, ' ').trim();
  if (!['merge', 'release'].includes(mode) || !/^\d+$/.test(number ?? '') || context === '' || (context !== undefined && mode !== 'merge') || overCap === '' || overCap?.startsWith('--')) {
    console.error('usage: pr-gate.mjs merge <PR> [--steward [--over-record-cap "<reason>"]] [--only <check,…>] [--status <context>] | pr-gate.mjs release <PR> [--skip-audit] | pr-gate.mjs audit');
    process.exit(2);
  }
  const slug = repoSlug();
  const pr = JSON.parse(gh(`repos/${slug}/pulls/${number}`));
  const read = (as = mode, of = names) => judge({ mode: as, slug, pr, flags, names: of, overCap });
  if (context === undefined) {
    const checks = read();
    console.log(render(checks));
    if (checks.some((c) => !c.ok)) process.exit(1);
    return;
  }
  // A status belongs to the commit, not to the pull request: one opened from the same head against
  // another branch has other files and another map, and would write over this one's.
  if (pr.base.ref !== pr.base.repo.default_branch) {
    console.log(`no ${context}: #${number} is against ${pr.base.ref}, not ${pr.base.repo.default_branch}`);
    return;
  }
  const { state, description } = readStatus(slug, pr, read);
  const run = process.env.GITHUB_RUN_ID && `${process.env.GITHUB_SERVER_URL}/${slug}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  // On the head that was judged: one pushed since has its own run.
  const fields = Object.entries({ state, context, description, ...(run && { target_url: run }) }).flatMap(([k, v]) => ['-f', `${k}=${v}`]);
  execFileSync('gh', ['api', '-X', 'POST', `repos/${slug}/statuses/${pr.head.sha}`, '--silent', ...fields], { encoding: 'utf8' });
  console.log(`STATUS ${context} ${state} on ${pr.head.sha.slice(0, 8)} — ${description}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
