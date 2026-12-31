#!/usr/bin/env node
// Which jobs of ci.yml and e2e.yml a change needs, for their `changes` job.
//
//   node scripts/ci-plan.mjs ci.yml|e2e.yml            in Actions: writes the job outputs
//   node scripts/ci-plan.mjs --diff <base> [<head>]    what a pull request with that diff would run
//
// `.github/ci-inputs.json` lists the files each job reads. On a pull request a job runs when the
// tree under test differs from the base in one of its files (or in its own definition in the
// workflow), and a job that is skipped would have given the answer the base has: its checkout holds
// only the files listed, so nothing else can change its result. That is what makes the list safe to
// keep by hand: a job that starts to read another file does not find it, and is red on the pull
// request that made it so, until the file is listed. (A job that walks a directory finds fewer files
// instead of failing. The runs below, which have the whole repository, are the net for that.)
//
// Everything runs, on the whole repository: a push to main that is not documentation only, a release
// pull request, a pull request against another branch (nothing says that branch is green), and any
// run this script cannot judge. A skipped job counts as passed for a required check, so a job is
// skipped only on an output that says `false`; when this script fails, every job runs.
//
// Outputs: `<job>` true|false, `<job>-files` the checkout's patterns (empty: the whole repository),
// and `<summary>` for a job that sums up others (`sums` in the list): true when one of them runs.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dirname, '..');
export const INPUTS = '.github/ci-inputs.json';
const git = (args, how = {}) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, ...how });

/**
 * The paths among `paths` that `patterns` take in. Git itself decides, with the rules
 * actions/checkout uses for a sparse checkout (non-cone), so the plan and the checkout cannot read
 * a pattern in two ways.
 */
export function matching(patterns, paths) {
  if (paths.length === 0) return [];
  const dir = mkdtempSync(join(tmpdir(), 'ci-plan-'));
  try {
    const rules = join(dir, 'rules');
    writeFileSync(rules, `${patterns.join('\n')}\n`);
    return git(['sparse-checkout', 'check-rules', '-z', '--no-cone', '--rules-file', rules], { input: paths.join('\0') })
      .split('\0')
      .filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The patterns of one job: its own, what every such job reads, and never a README. */
export const patternsOf = (inputs, job) => [...inputs.everyJob, ...job.reads, ...inputs.never];

/**
 * A workflow's text cut into `{ head, jobs: { name: text } }`, without the comments between jobs.
 * Anything before the first job is `head`.
 */
export function jobTexts(text) {
  const out = { head: '', jobs: {} };
  let inJobs = false;
  let name;
  for (const line of text.split('\n')) {
    if (/^( {2})?#/.test(line) || line.trim() === '') continue;
    if (/^\S/.test(line)) {
      inJobs = /^jobs:/.test(line);
      name = undefined;
    }
    const start = inJobs && /^ {2}([\w-]+):/.exec(line);
    if (start) name = start[1];
    if (name === undefined) out.head += `${line}\n`;
    else out.jobs[name] = `${out.jobs[name] ?? ''}${line}\n`;
  }
  return out;
}

/**
 * The plan for one workflow: `{ job: { run, why, files } }`, summaries included.
 * `changed`: the paths that differ from a tree known to be green. `before` / `after`: the workflow's
 * text in the two trees. `whole`: why the whole repository is needed, if it is.
 */
export function plan({ inputs, workflow, changed, before, after, whole }) {
  const { jobs, sums = {} } = inputs.workflows[workflow];
  const out = {};
  const code = matching(inputs.code, changed);
  const wholeFiles = matching(inputs.whole, changed);
  const was = jobTexts(before ?? '');
  const is = jobTexts(after ?? '');
  const why = whole ?? (wholeFiles.length > 0 ? `${wholeFiles[0]} changed` : undefined);
  for (const [name, job] of Object.entries(jobs)) {
    if (code.length === 0 && whole !== undefined && changed.length > 0) {
      out[name] = { run: false, why: 'documentation only' };
      continue;
    }
    if (why !== undefined) {
      out[name] = { run: true, why, files: [] };
      continue;
    }
    const files = job.reads === undefined ? [] : patternsOf(inputs, job);
    const hits = job.reads === undefined ? code : matching(files, changed);
    // A summary has nothing to sum up unless its parts run, so a change to it is a change to them.
    const summaries = Object.keys(sums).filter((s) => sums[s].includes(name));
    const own =
      was.head !== is.head
        ? `${workflow} changed outside its jobs`
        : ['changes', name, ...summaries].filter((j) => was.jobs[j] !== is.jobs[j]).map((j) => `${workflow} changed its job ${j}`)[0];
    const reason = own ?? (hits.length > 0 ? `${hits[0]}${hits.length > 1 ? ` and ${hits.length - 1} more` : ''}` : undefined);
    out[name] = reason === undefined ? { run: false, why: 'none of its files changed' } : { run: true, why: reason, files };
  }
  for (const [name, parts] of Object.entries(sums)) {
    const run = parts.some((p) => out[p].run);
    out[name] = { run, why: `sums up ${parts.join(', ')}` };
  }
  return out;
}

const diff = (base, head) => git(['diff', '--name-only', '--no-renames', '-z', base, head]).split('\0').filter(Boolean);
const fileAt = (rev, path) => {
  try {
    return git(['show', `${rev}:${path}`], { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined; // not there in that tree
  }
};

/**
 * What to compare this run's tree with: `{ base }`, or `{ base, whole }` / `{ whole }` when every
 * job is to run on the whole repository (with a base, unless only documentation differs from it).
 */
export function baseOf(env, run = git, api = (path) => execFileSync('gh', ['api', path], { encoding: 'utf8' })) {
  if (env.EVENT_NAME === 'pull_request') {
    // The checkout is the merge commit; its first parent is the base this run was merged with.
    run(['rev-parse', '--verify', '--quiet', 'HEAD^2']);
    if (env.BASE_REF !== env.DEFAULT_BRANCH) return { base: 'HEAD^1', whole: `a pull request against ${env.BASE_REF}` };
    return { base: 'HEAD^1' };
  }
  if (env.EVENT_NAME !== 'push') return { whole: `event ${env.EVENT_NAME}` };
  // Not the commit before this push: its run may have been cancelled by this one, or be red, and a
  // documentation commit on top would then leave main green with code nobody ran.
  let green;
  try {
    const runs = JSON.parse(
      api(`repos/${env.GITHUB_REPOSITORY}/actions/workflows/${env.WORKFLOW}/runs?branch=${env.DEFAULT_BRANCH}&event=push&status=success&per_page=1`),
    );
    green = runs.workflow_runs?.[0]?.head_sha;
    if (!/^[0-9a-f]{40}$/.test(green ?? '')) return { whole: 'no green run on main to compare with' };
    run(['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', green]);
  } catch (e) {
    // GitHub did not answer: everything runs, and main is not red for it.
    console.error(e.message);
    return { whole: 'could not read the last green push' };
  }
  return { base: green, whole: `differs from ${green.slice(0, 8)}, the last green push` };
}

function render(workflow, result) {
  return Object.entries(result)
    .map(([name, j]) => `${workflow} ${j.run ? 'run ' : 'skip'} ${name}: ${j.why}`)
    .join('\n');
}

function main(argv) {
  const inputs = JSON.parse(readFileSync(join(ROOT, INPUTS), 'utf8'));
  if (argv[0] === '--diff') {
    const [, base, head = 'HEAD'] = argv;
    const from = git(['merge-base', base, head]).trim();
    for (const workflow of Object.keys(inputs.workflows)) {
      const path = `.github/workflows/${workflow}`;
      console.log(render(workflow, plan({ inputs, workflow, changed: diff(from, head), before: fileAt(from, path), after: fileAt(head, path) })));
    }
    return;
  }
  const workflow = argv[0];
  if (inputs.workflows[workflow] === undefined) throw new Error(`usage: ci-plan.mjs ${Object.keys(inputs.workflows).join('|')} | --diff <base> [<head>]`);
  const path = `.github/workflows/${workflow}`;
  const { base, whole } = baseOf({ ...process.env, WORKFLOW: workflow });
  const changed = base === undefined ? [] : diff(base, 'HEAD');
  const result = plan({
    inputs,
    workflow,
    changed,
    before: base === undefined ? undefined : fileAt(base, path),
    after: fileAt('HEAD', path),
    // Nothing differs (a push that puts main back to a green tree, an empty pull request): run it all.
    whole: whole ?? (changed.length === 0 ? 'no changed files' : undefined),
  });
  const text = render(workflow, result);
  console.log(text);
  let out = '';
  for (const [name, j] of Object.entries(result)) {
    const end = randomUUID();
    out += `${name}=${j.run}\n${name}-files<<${end}\n${(j.files ?? []).join('\n')}\n${end}\n`;
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, out);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\`\`\`\n${text}\n\`\`\`\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv.slice(2));
