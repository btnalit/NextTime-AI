#!/usr/bin/env node
// scripts/guards/gate-loosened.mjs — a pull request that makes a gate looser says who allowed it
// (docs/runbooks/dev-loop.md §5). Whoever edits the loop may make it stricter; only the maintainer
// lowers a threshold. Before this, a lower risk tier or a seat less in docs/state/review-map.json
// passed with the docs seat alone. Against a base, four things count as looser:
//
//   risk      a file that the base has too is routed at a lower tier than the base's map routes it;
//   seats     a seat the base's map asks for such a file is not asked any more;
//   label     a label of `labelSeats` asks for a seat less;
//   checks    `repository.requiredChecks` of docs/state/loop.json has a check less.
//
// The first two go by what each file is routed to, not by how the map is written: a rule may be
// renamed, split or reordered. A path that goes away with its file is not looser, and neither is the
// first route of a new file: no file lost anything. What is loosened in code is not seen here: a
// check taken out of scripts/pr-gate.mjs or a condition put on a CI job (both R3, so the host-ci seat
// reads them). Nor are the other fields of the two files that the merge gate reads: `verdictRef`,
// `stewardOnly` and `cadence.recordBatchesPerDayMax`, which the docs seat reads. Ratchets and document ceilings have their own guards (ratchet-shrinks.mjs,
// loop-ledger.mjs).
//
// A looser pull request passes with the `ratchet-raise` label (`--allow-raise`; it also asks for the
// host-ci seat) and a new T3 row in docs/state/loop-changes.json, whose `approvedBy` its guard demands.
//
// Run: node scripts/guards/gate-loosened.mjs --base <git ref> [--allow-raise]
import { pathToFileURL } from 'node:url';
import { REVIEW_MAP, route } from '../review-route.mjs';
import { LOOP_CHANGES } from './loop-changes.mjs';
import { LOOP_STATE, git } from './loop-ledger.mjs';

/** What `head` lets through that `base` did not, as printable lines. Each side is `{ map, loop }`; `files` are those both have. */
export function loosened(base, head, files) {
  const found = [];
  const byChange = new Map(); // the change -> the files it hits
  const routed = (map) => new Map(route(map, files).groups.flatMap((g) => g.files.map((f) => [f, g])));
  const [before, after] = [routed(base.map), routed(head.map)];
  const note = (change, file) => byChange.set(change, [...(byChange.get(change) ?? []), file]);
  for (const file of files) {
    const [was, now] = [before.get(file), after.get(file)];
    if (now.risk < was.risk) note(`risk ${was.risk} -> ${now.risk}`, file); // R0 < R1 < R2 < R3
    for (const seat of was.seats.filter((s) => !now.seats.includes(s))) note(`no longer asks the ${seat} seat`, file);
  }
  for (const [change, hit] of byChange) found.push(`${REVIEW_MAP}: ${change} for ${hit[0]}${hit.length > 1 ? ` and ${hit.length - 1} more` : ''}`);
  for (const [label, seats] of Object.entries(base.map.labelSeats ?? {})) {
    for (const seat of seats.filter((s) => !(head.map.labelSeats?.[label] ?? []).includes(s))) found.push(`${REVIEW_MAP}: the label ${label} no longer asks the ${seat} seat`);
  }
  const checks = head.loop.repository?.requiredChecks ?? [];
  for (const check of (base.loop.repository?.requiredChecks ?? []).filter((c) => !checks.includes(c))) found.push(`${LOOP_STATE}: ${check} is no longer a required check`);
  return found;
}

/** loosened() between two commits. Throws when one of them cannot be read. */
export function loosenedBetween(base, head) {
  const text = (ref, file) => {
    const out = git(['show', `${ref}:${file}`]);
    if (out === undefined) throw new Error(`cannot read ${file} at ${ref}`);
    return out;
  };
  const at = (ref) => ({ map: JSON.parse(text(ref, REVIEW_MAP)), loop: JSON.parse(text(ref, LOOP_STATE)) });
  const files = (ref) => git(['ls-tree', '-r', '--name-only', ref]).split('\n').filter(Boolean);
  const before = new Set(files(base));
  return loosened(at(base), at(head), files(head).filter((f) => before.has(f)));
}

/** The ids of the T3 rows that `head` has and `base` does not. */
export function newApprovals(base, head) {
  const known = new Set((base?.changes ?? []).map((r) => r.id));
  return (head?.changes ?? []).filter((r) => r.tier === 'T3' && r.approvedBy && !known.has(r.id)).map((r) => r.id);
}

function main() {
  const args = process.argv.slice(2);
  const base = args.includes('--base') ? args[args.indexOf('--base') + 1] : undefined;
  if (!base) {
    console.error('usage: gate-loosened.mjs --base <git ref> [--allow-raise]');
    process.exit(2);
  }
  const found = loosenedBetween(base, 'HEAD');
  const ledger = (ref) => JSON.parse(git(['show', `${ref}:${LOOP_CHANGES}`]) ?? '{}');
  const approvals = newApprovals(ledger(base), ledger('HEAD'));
  const missing = [
    ...(args.includes('--allow-raise') ? [] : ['the ratchet-raise label']),
    ...(approvals.length > 0 ? [] : [`a new T3 row in ${LOOP_CHANGES} that says who allowed it ("approvedBy")`]),
  ];
  const ok = found.length === 0 || missing.length === 0;
  for (const f of found) console[ok ? 'log' : 'error'](`gate-loosened: ${f}${ok ? ` (allowed: ${approvals.join(', ')})` : ''}`);
  if (!ok) {
    console.error(`gate-loosened: this makes a gate looser, which only the maintainer allows. Missing: ${missing.join(', and ')}.`);
    process.exit(1);
  }
  console.log(`gate-loosened: OK against ${base}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
