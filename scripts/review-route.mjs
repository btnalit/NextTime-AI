#!/usr/bin/env node
// scripts/review-route.mjs — which review a change needs, decided by the paths it touches
// (docs/runbooks/dev-loop.md §3). The map is docs/state/review-map.json: ordered rules, each with
// a risk tier (R0–R3) and the review seats it requires. A file takes the first rule it matches;
// the change takes the highest tier and the union of the seats. The author cannot lower the
// result: it is computed again by scripts/pr-gate.mjs before the merge.
//
//   node scripts/review-route.mjs --base origin/main     the diff from the merge base to HEAD
//   node scripts/review-route.mjs --pr 1597              the files of a pull request (needs `gh`)
//   node scripts/review-route.mjs --files a.ts b.md      the given paths
//   node scripts/review-route.mjs --check                the map itself is well-formed, and every
//                                                        path in it still matches a tracked file
//
// Add --json for machine output.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { git, isDay, readRepoFile } from './guards/loop-ledger.mjs';
import { globToRegExp } from './guards/staging-paths.mjs';

export const REVIEW_MAP = 'docs/state/review-map.json';
const RISKS = ['R0', 'R1', 'R2', 'R3'];
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Shape problems of the map as printable lines. */
export function lintMap(map) {
  const problems = [];
  const need = (ok, message) => ok || problems.push(`${REVIEW_MAP}: ${message}`);
  need(map?.schema === 1, '"schema" must be 1');
  const seats = Object.keys(map?.seats ?? {});
  need(seats.length > 0, '"seats" must name at least one seat');
  need(Array.isArray(map?.stewardOnly), '"stewardOnly" must be a list of paths');
  // A PR label that adds seats whatever the paths (dev-loop §2.1: a ratchet raise is host-ci's).
  need(
    map?.labelSeats === undefined ||
      (typeof map.labelSeats === 'object' &&
        !Array.isArray(map.labelSeats) &&
        Object.values(map.labelSeats).every((list) => Array.isArray(list) && list.length > 0 && list.every((s) => seats.includes(s)))),
    '"labelSeats" must map a label to a non-empty list of seats named in "seats"',
  );
  // Seats whose pass must say what it was judged against (pr-gate.mjs refProblems, dev-loop §3).
  if (map?.verdictRef !== undefined) {
    const { seats: asked, since, plain } = map.verdictRef ?? {};
    need(Array.isArray(asked) && asked.every((s) => seats.includes(s)), '"verdictRef.seats" must be a list of seats named in "seats"');
    // Compared with GitHub's timestamps, so it says its time zone.
    need(isDay(TIMESTAMP.exec(since)?.[1]) && !Number.isNaN(Date.parse(since)), '"verdictRef.since" must be an ISO timestamp such as 2026-12-26T00:00:00Z');
    need(
      Array.isArray(plain) && plain.every((p) => typeof p === 'string' && /^[\w.-]+$/.test(p)),
      '"verdictRef.plain" must be a list of tokens a verdict line can carry (letters, digits, "_", "." and "-")',
    );
  }
  const rules = [...(map?.rules ?? []), map?.default].filter(Boolean);
  need((map?.rules ?? []).length > 0 && map?.default, '"rules" and "default" are required');
  for (const rule of rules) {
    const where = `rule "${rule.name ?? '?'}"`;
    need(typeof rule.name === 'string' && rule.name !== '', 'every rule has a name');
    need(RISKS.includes(rule.risk), `${where}: risk must be one of ${RISKS.join(' / ')}`);
    need(Array.isArray(rule.seats) && rule.seats.every((s) => seats.includes(s)), `${where}: seats must be listed in "seats"`);
    // Anything above R0 is looked at by someone other than the author.
    need(rule.risk === 'R0' || (rule.seats ?? []).length > 0, `${where}: ${rule.risk} needs at least one seat`);
    if (rule !== map.default) need(Array.isArray(rule.paths) && rule.paths.length > 0, `${where}: paths must not be empty`);
  }
  return problems;
}

/** A test, test-helper or Playwright file (`x.test.ts`, `x.test-helpers.ts`, `x.spec.ts`). */
const isTestFile = (file) => /\.test[.-][^/]*$|\.spec\.[cm]?[jt]sx?$/.test(file);

/** Whether a path of the map still covers what it named, given the tracked files it matches:
 *    - it matches a file that is not a test: yes;
 *    - it matches only tests and is a directory glob (`…/**`): yes, a test directory named on purpose;
 *    - it matches only tests and names a file (`Foo*`): no — `Foo.tsx` moved and left `Foo.test.tsx`;
 *    - it matches nothing: no. */
export function pathIsAlive(pattern, matched) {
  if (matched.some((file) => !isTestFile(file))) return true;
  return matched.length > 0 && pattern.endsWith('/**');
}

/** Paths of the map that no longer cover what they named, as printable lines. A rule names the
 *  files it sends to a seat; when one is moved or renamed the line keeps passing the shape check,
 *  covers nothing, and the file falls through to a later, lower rule.
 *
 *  What this cannot see: one file leaving a directory glob that still matches its siblings, and a
 *  new file that belongs in a rule and was never listed. Those take a person reading the map. */
export function deadPaths(map, files) {
  const problems = [];
  for (const rule of map?.rules ?? []) {
    for (const pattern of rule.paths ?? []) {
      const matcher = globToRegExp(pattern);
      if (!pathIsAlive(pattern, files.filter((file) => matcher.test(file)))) {
        problems.push(
          `${REVIEW_MAP}: rule "${rule.name}": ${pattern} no longer matches the file it named — if the file moved, point the rule at where it went; remove the line only if the code is gone`,
        );
      }
    }
  }
  return problems;
}

/**
 * The route of a list of changed paths: `{ risk, seats, stewardOnly, groups, labelSeats }`.
 * `labels` are the PR's labels; one listed in the map's `labelSeats` adds its seats.
 */
export function route(map, files, labels = []) {
  const rules = map.rules.map((rule) => ({ rule, matchers: rule.paths.map(globToRegExp) }));
  const groups = new Map(); // rule name -> { rule, files }
  for (const file of files) {
    const hit = rules.find((r) => r.matchers.some((re) => re.test(file)))?.rule ?? map.default;
    if (!groups.has(hit.name)) groups.set(hit.name, { name: hit.name, risk: hit.risk, seats: hit.seats, files: [] });
    groups.get(hit.name).files.push(file);
  }
  const list = [...groups.values()].sort((a, b) => RISKS.indexOf(b.risk) - RISKS.indexOf(a.risk));
  const labelSeats = [...new Set(Object.entries(map.labelSeats ?? {}).filter(([label]) => labels.includes(label)).flatMap(([, seats]) => seats))];
  return {
    risk: list.length === 0 ? undefined : list[0].risk,
    seats: Object.keys(map.seats).filter((seat) => list.some((g) => g.seats.includes(seat)) || labelSeats.includes(seat)),
    stewardOnly: files.filter((f) => map.stewardOnly.includes(f)),
    groups: list,
    labelSeats,
  };
}

export function render(map, result) {
  if (result.risk === undefined) return 'no changed files (an empty change has no route)';
  const seatNames = result.seats.map((s) => `${s}（${map.seats[s]}）`);
  const lines = [
    `risk: ${result.risk}`,
    `seats: ${seatNames.length > 0 ? seatNames.join(', ') : '(none — the steward merges on green checks)'}`,
  ];
  if (result.stewardOnly.length > 0) lines.push(`steward-only files: ${result.stewardOnly.join(', ')}`);
  if ((result.labelSeats ?? []).length > 0) lines.push(`  + ${result.labelSeats.join(', ')}: a label on the PR asks for them (labelSeats)`);
  for (const g of result.groups) {
    const more = g.files.length > 1 ? ` (+${g.files.length - 1})` : '';
    lines.push(`  ${g.risk} ${g.name} [${g.seats.join(', ') || '-'}]: ${g.files[0]}${more}`);
  }
  return lines.join('\n');
}

export const readMap = () => JSON.parse(readRepoFile(REVIEW_MAP));

const ghJson = (path) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));

/**
 * The changes of a pull request, one entry a file as GitHub lists them, all pages. They are all of
 * them or an error: as many as the pull request says it has, so no route comes from a part of it.
 */
export function pullChanges(slug, number, getJson = ghJson) {
  const changes = [];
  for (let page = 1; ; page++) {
    const batch = getJson(`repos/${slug}/pulls/${number}/files?per_page=100&page=${page}`);
    changes.push(...batch);
    if (batch.length < 100) break;
  }
  const { changed_files: total } = getJson(`repos/${slug}/pulls/${number}`);
  if (changes.length !== total) throw new Error(`#${number}: read ${changes.length} changed files, the pull request says ${total}`);
  return changes;
}

/** The paths of `changes` (pullChanges), old and new name of a rename. */
export const pathsOf = (changes) => changes.flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]);

/**
 * The labels a pull request has or ever had: one taken off after CI ran with it (a ratchet raise
 * let through by `ratchet-raise`) still counts, so it cannot drop the seats it asked for.
 */
export function prLabels(slug, number) {
  const names = new Set();
  for (let page = 1; ; page++) {
    const batch = JSON.parse(
      execFileSync('gh', ['api', `repos/${slug}/issues/${number}/events?per_page=100&page=${page}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }),
    );
    for (const e of batch) if (e.event === 'labeled' && e.label?.name) names.add(e.label.name);
    if (batch.length < 100) break;
  }
  const current = JSON.parse(execFileSync('gh', ['api', `repos/${slug}/issues/${number}/labels?per_page=100`], { encoding: 'utf8' }));
  for (const l of current) names.add(l.name);
  return [...names];
}

export function repoSlug() {
  const slug = process.env.GITHUB_REPOSITORY ?? /github\.com[:/]([^/]+\/[^/.\s]+)/.exec(git(['remote', 'get-url', 'origin']) ?? '')?.[1];
  if (!slug) throw new Error('cannot tell the repository: set GITHUB_REPOSITORY=owner/name');
  return slug;
}

function main() {
  const args = process.argv.slice(2);
  const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const map = readMap();
  const problems = lintMap(map);
  if (problems.length === 0 && args.includes('--check')) {
    const tracked = git(['ls-files']);
    if (tracked === undefined) problems.push('cannot list the tracked files (git ls-files failed)');
    else problems.push(...deadPaths(map, tracked.split('\n').filter(Boolean)));
  }
  if (problems.length > 0 || args.includes('--check')) {
    for (const p of problems) console.error(`review-route: ${p}`);
    if (problems.length === 0) console.log('review-route: map OK');
    process.exit(problems.length > 0 ? 1 : 0);
  }
  let files;
  let labels = [];
  if (args.includes('--files')) files = args.slice(args.indexOf('--files') + 1).filter((a) => !a.startsWith('--'));
  else if (value('--pr')) {
    files = pathsOf(pullChanges(repoSlug(), value('--pr')));
    labels = prLabels(repoSlug(), value('--pr'));
  }
  else if (value('--base')) {
    const out = git(['diff', '--name-only', `${value('--base')}...HEAD`]);
    if (out === undefined) {
      console.error(`review-route: cannot diff against ${value('--base')}`);
      process.exit(2);
    }
    files = out.split('\n').filter(Boolean);
  } else {
    console.error('usage: review-route.mjs (--base <ref> | --pr <number> | --files <path>… | --check) [--json]');
    process.exit(2);
  }
  const result = route(map, files, labels);
  console.log(args.includes('--json') ? JSON.stringify(result, null, 2) : render(map, result));
  if (result.risk === undefined) process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
