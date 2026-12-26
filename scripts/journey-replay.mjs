#!/usr/bin/env node
// scripts/journey-replay.mjs — runs the present deploy/accept/journey-check.mjs over what the checks of
// earlier real-model journeys were given, and counts again. For when the check itself was found to
// have misjudged a report: nobody corrects a count by hand, the check is corrected and every kept
// run goes through it (docs/runbooks/host-accept-real-model.md §12).
//
//   node scripts/journey-replay.mjs <dir>...
//
// <dir> is `journey-inputs` of a staging run's log artifact: `<run>.run`, the run's RUN line, and
// `<run>.in`, what its check read (accept-s2-journeys.sh journey_archive). One REPLAY line per run and
// one TOTAL line per <dir>.
//
// A run counts as ok when the check passes now and the rest of the run was in order: its goal got to
// the requester with its review passed. Two things the replay cannot change:
//   - a leak: the planted credentials are masked in what was kept, so the first answer stands;
//   - a run whose check passed and that failed all the same (the goal did not complete).
//
// Exit 0 when every run could be counted. 1 when one could not — its input is missing or cannot be
// read — or there is none: that round is void, not counted short.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkJourney, KINDS, parseInput } from '../deploy/accept/journey-check.mjs';

/** `key=value` of a RUN line; the first of a name counts, as `outcome` is there twice. */
export function runFields(line) {
  const fields = {};
  for (const [, key, value] of line.matchAll(/(?:^|\s)([a-z_]+)=(\S*)/g)) fields[key] ??= value;
  return fields;
}

/** One run: `{ was, now, kinds, ok }`, or `{ error }`. `input` is undefined when none was kept. */
export function replay(line, input) {
  const run = runFields(line);
  if (!run.outcome || !run.check) return { error: 'its RUN line cannot be read' };
  const was = { ok: run.outcome === 'ok', check: run.check, kinds: run.kinds ?? 'none' };
  // The goal never ran (no plan, or not the one asked for): there was nothing to check.
  if (run.check === 'not_run') return { was, now: 'not_run', kinds: 'none', ok: false };
  if (input === undefined) return { error: 'what its check read was not kept' };
  let problems;
  try {
    problems = checkJourney(parseInput(input)).filter((p) => p.kind !== 'leak');
  } catch (err) {
    return { error: String(err?.message ?? err).slice(0, 200) };
  }
  const leaked = /(^|,)leak:/.test(was.kinds);
  const count = (kind) => problems.filter((p) => p.kind === kind).length;
  const kinds = [
    ...KINDS.filter((k) => count(k) > 0).map((k) => `${k}:${count(k)}`),
    ...(leaked ? ['leak:kept'] : []),
  ];
  const pass = kinds.length === 0;
  const through = /^verifying\|/.test(run.state ?? '') && /:passed$/.test(run.review ?? '');
  return {
    was,
    now: pass ? 'pass' : 'fail',
    kinds: kinds.join(',') || 'none',
    ok: pass && through && !(was.check === 'pass' && !was.ok),
  };
}

function main(dirs) {
  if (dirs.length === 0) {
    console.error('usage: node scripts/journey-replay.mjs <dir>...');
    return 1;
  }
  let bad = 0;
  for (const dir of dirs) {
    const names = readdirSync(dir);
    const stems = [
      ...new Set(names.filter((n) => /\.(run|in)$/.test(n)).map((n) => n.replace(/\.\w+$/, ''))),
    ];
    let wasOk = 0;
    let nowOk = 0;
    let unread = 0;
    for (const stem of stems.sort()) {
      const read = (ending) => {
        const file = path.join(dir, stem + ending);
        return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
      };
      const line = read('.run');
      const got =
        line === undefined ? { error: 'its RUN line was not kept' } : replay(line, read('.in'));
      if (got.error) {
        unread += 1;
        console.log(`REPLAY ${stem} void: ${got.error}`);
        continue;
      }
      if (got.was.ok) wasOk += 1;
      if (got.ok) nowOk += 1;
      console.log(
        `REPLAY ${stem} skills=${runFields(line).skills ?? 'none'} was=${got.was.ok ? 'ok' : 'fail'} check=${got.was.check}/${got.was.kinds} now=${got.ok ? 'ok' : 'fail'} check=${got.now}/${got.kinds}`,
      );
    }
    console.log(`TOTAL ${dir} runs=${stems.length} was_ok=${wasOk} now_ok=${nowOk} void=${unread}`);
    if (unread > 0 || stems.length === 0) bad = 1;
  }
  return bad;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main(process.argv.slice(2));
