#!/usr/bin/env node
// scripts/guards/journeys.mjs — where each user journey is verified, and where it is not, is data
// (docs/runbooks/dev-loop.md §2.3). On 2026-12-23 three journeys were handed to the maintainer to
// try by hand on the host while no automated layer covered them. Nothing was red, because "not
// covered" was a sentence in a plan and nothing read it. docs/state/journeys.json has a row for
// each journey and a cell for each of the four layers it can be verified at (`pr` every pull
// request, `staging` the rehearsal with the fake model, `real` the real model, `host` the
// maintainer's host), and a cell that is missing or says nothing fails here:
//
//   journeys       schema 1; a journey has a unique kebab-case id, a name and exactly the four
//                  layers.
//   cells          either `na`, the reason why the layer does not apply, and nothing else; or at
//                  least one of `covered`, `gaps` and, at the host only, `manual`.
//   covered        the file is in the repository and has the literal (`has`), so coverage that was
//                  deleted or renamed does not go on counting.
//   gaps           what is missing, and either the `task` that closes it, which is in a lane's
//                  queue (docs/state/stage.json), or why it is left open (`accepted`). `gate` marks
//                  a gap to close before the next host upgrade, so it needs a task.
//   decisions      `na` and `accepted` are somebody's decision, not a fact: `by` says whose and when
//                  (「协调线程 2026-12-25」). Against a base, a new one must have it.
//   against a base (`--base <ref>`) a journey is not dropped, `mustPlace` does not narrow, and a
//                  cell does not say less: its `covered`, `gaps` and `manual` are counted, so each
//                  gap goes for an entry of its own in `covered` and evidence that goes leaves a
//                  gap. A `gate` goes the same way or for an `accepted`, and only where a review
//                  seat looks: this table asks for none (review-map.json), so when it is all that a
//                  pull request changes nobody would see a gap that holds the host upgrade go. A
//                  reviewed exception carries the `ratchet-raise` label (`--allow-raise`), as
//                  scripts/guards/stage-ledger.mjs, and the label brings the host-ci seat.
//   host           a journey that is run on the host has a staging scenario first, or says why
//                  staging does not apply: a person is not the first one to try it.
//   mustPlace      every file of a listed directory with the listed suffix is in some journey's
//                  `covered`, so a new end-to-end spec cannot stay out of the table. An entry that
//                  matches no file (the directory was renamed) checks nothing, so it fails.
//
// No dependencies (the `guards` job does not install any). Nothing here passes on an empty sample:
// a missing file or no journeys is a failure.
//
// Run: node scripts/guards/journeys.mjs [--base <git ref> [--allow-raise]]
// (also part of `pnpm ci:guards`).
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readMap, route } from '../review-route.mjs';
import { REPO_ROOT, git, readRepoFile } from './loop-ledger.mjs';
import { STAGE_STATE, lintStage, queueItems, readStage } from './stage-ledger.mjs';

export const JOURNEYS_STATE = 'docs/state/journeys.json';
/** Where a journey can be verified, in the order a change goes through them. */
export const LAYERS = ['pr', 'staging', 'real', 'host'];

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const filled = (v) => typeof v === 'string' && v.trim() !== '';
const list = (v) => (Array.isArray(v) ? v : []);

/**
 * Problems of the parsed docs/state/journeys.json as printable lines; `[]` means it is clean.
 * `queueIds` are the ids of the stage's queue items. `fileText(path)` gives a repository file's
 * text, undefined when there is none, and `listDir(dir)` the names of the files in a directory.
 * Without `fileText` no `covered` entry is looked up (each counts as it stands); without `listDir`
 * no directory of `mustPlace` is listed. The guard passes both; only a caller that has no checkout
 * to look in leaves them out.
 */
export function lintJourneys(data, { queueIds = [], fileText, listDir } = {}) {
  const problems = [];
  const need = (ok, message) => ok || problems.push(`${JOURNEYS_STATE}: ${message}`);
  const onlyKeys = (where, value, keys) => {
    for (const key of Object.keys(value)) need(keys.includes(key), `${where}: unknown key "${key}" (it can have ${keys.join(' / ')})`);
  };
  /** `by` goes with a decision (`na`, `accepted`), and says who took it and on which day. */
  const lintBy = (where, by, decision) => {
    if (by === undefined) return;
    need(decision !== undefined, `${where}: "by" says who decided an "na" or an "accepted", and there is none`);
    need(filled(by) && /\d{4}-\d{2}-\d{2}/.test(by), `${where}: "by" says who decided it and on which day (协调线程 2026-12-25), not ${JSON.stringify(by)}`);
  };
  const tasks = new Set(queueIds);
  const placed = new Set();

  /** Whether a `covered` entry holds: the file it names is there and has the literal. */
  const lintCovered = (where, entry) => {
    if (!filled(entry?.file)) {
      need(false, `${where}: every "covered" entry names a "file"`);
      return false;
    }
    placed.add(entry.file);
    onlyKeys(`${where}, covered by ${entry.file}`, entry, ['file', 'has']);
    if (entry.has !== undefined && !filled(entry.has)) {
      need(false, `${where}, covered by ${entry.file}: "has" must be a non-empty literal when given`);
      return false;
    }
    if (!fileText) return true;
    const text = fileText(entry.file);
    if (text === undefined) {
      need(false, `${where}: covered by ${entry.file}, which is not a file of the repository`);
      return false;
    }
    if (entry.has === undefined || text.includes(entry.has)) return true;
    need(false, `${where}: covered by ${entry.file}, which does not contain ${JSON.stringify(entry.has)}`);
    return false;
  };

  const lintGap = (where, gap) => {
    if (!isObject(gap)) {
      need(false, `${where}: a gap must be an object`);
      return;
    }
    need(filled(gap.what), `${where}: a gap needs a "what"`);
    const at = `${where}, gap ${JSON.stringify(gap.what)}`;
    onlyKeys(at, gap, ['what', 'task', 'accepted', 'by', 'gate']);
    lintBy(at, gap.by, gap.accepted);
    need((gap.task === undefined) !== (gap.accepted === undefined), `${at}: name either the "task" that closes it or, in "accepted", why it is left open`);
    if (gap.task !== undefined) need(tasks.has(gap.task), `${at}: task ${JSON.stringify(gap.task)} is in no lane's queue (${STAGE_STATE}), so nobody is going to close it`);
    need(gap.accepted === undefined || filled(gap.accepted), `${at}: "accepted" says why it is left open`);
    need(gap.gate === undefined || gap.gate === true, `${at}: "gate" is true or left out`);
    need(gap.gate === undefined || gap.task !== undefined, `${at}: a "gate" gap is closed before the next host upgrade, so it needs a "task"`);
  };

  /** What a cell says: whether it is `na`, and how many of its `covered` entries hold. */
  const lintCell = (where, layer, cell) => {
    onlyKeys(where, cell, ['na', 'by', 'covered', 'gaps', 'manual']);
    lintBy(where, cell.by, cell.na);
    const says = ['covered', 'gaps', 'manual'].filter((key) => cell[key] !== undefined);
    if (cell.na !== undefined) {
      need(filled(cell.na), `${where}: "na" says why the layer does not apply`);
      need(says.length === 0, `${where}: "na" stands alone, so it cannot also have ${says.map((key) => `"${key}"`).join(' and ')}`);
      return { na: true, holding: 0 };
    }
    need(says.length > 0, `${where}: the cell says nothing — what covers it ("covered"), what is missing ("gaps"), or why the layer does not apply ("na")`);
    for (const key of ['covered', 'gaps']) {
      need(cell[key] === undefined || list(cell[key]).length > 0, `${where}: "${key}" must be a non-empty list when given`);
    }
    if (cell.manual !== undefined) {
      need(layer === 'host', `${where}: "manual" is for the host layer only; elsewhere what a person does covers nothing`);
      need(filled(cell.manual), `${where}: "manual" says what a person does`);
    }
    for (const gap of list(cell.gaps)) lintGap(where, gap);
    return { na: false, holding: list(cell.covered).filter((entry) => lintCovered(where, entry)).length };
  };

  need(data?.schema === 1, '"schema" must be 1');
  const journeys = list(data?.journeys);
  need(journeys.length > 0, '"journeys" must list at least one journey (an empty sample is not a pass)');
  const seen = new Set();
  for (const journey of journeys) {
    const where = `journey ${journey?.id}`;
    need(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(journey?.id ?? ''), `${where}: every journey needs a kebab-case "id"`);
    need(!seen.has(journey?.id), `${where}: the id is used twice`);
    seen.add(journey?.id);
    need(filled(journey?.name), `${where}: "name" must not be empty`);

    const layers = isObject(journey?.layers) ? journey.layers : {};
    for (const layer of Object.keys(layers)) need(LAYERS.includes(layer), `${where}: unknown layer "${layer}" (the layers are ${LAYERS.join(' / ')})`);
    const cells = {};
    for (const layer of LAYERS) {
      const ok = isObject(layers[layer]);
      need(ok, `${where}: layer "${layer}" is missing — a layer that does not apply says so with "na"`);
      if (ok) cells[layer] = lintCell(`${where}, ${layer}`, layer, layers[layer]);
    }
    // An entry that does not hold is not a scenario. A missing staging cell is already named above.
    const onHost = isObject(layers.host) && (layers.host.manual !== undefined || list(layers.host.covered).length > 0);
    if (onHost && cells.staging) {
      need(
        cells.staging.na || cells.staging.holding > 0,
        `${where}, host: handed to the host with no staging scenario — name one in the "covered" of its staging cell, or say there with "na" why staging does not apply (dev-loop §2.3)`,
      );
    }
  }

  need(list(data?.mustPlace).length > 0, '"mustPlace" must be a non-empty list of { dir, suffix }');
  for (const entry of list(data?.mustPlace)) {
    if (!filled(entry?.dir) || !filled(entry?.suffix)) {
      need(false, `every "mustPlace" entry needs a "dir" and a "suffix", not ${JSON.stringify(entry)}`);
      continue;
    }
    onlyKeys(`mustPlace ${entry.dir}`, entry, ['dir', 'suffix']);
    if (!listDir) continue;
    const names = listDir(entry.dir).filter((n) => n.endsWith(entry.suffix));
    need(names.length > 0, `mustPlace ${entry.dir}: no file there ends in ${entry.suffix}, so it checks nothing — was the directory renamed?`);
    for (const name of names) {
      const file = path.posix.join(entry.dir, name);
      need(placed.has(file), `mustPlace: ${file} is in no journey's "covered" — add it to the journey it verifies`);
    }
  }
  return problems;
}

/**
 * What `now` changes against the base's table `was` that nobody would see otherwise, as
 * `[{ line, allowed }]` (the header says the rules). `seats` are the review seats that the changed
 * files ask for. `allowed` marks what the ratchet-raise label lets through; a decision only has to
 * name who took it. Both tables pass lintJourneys.
 */
export function tableChanges(was, now, seats) {
  const out = [];
  const report = (line, allowed = true) => out.push({ line, allowed });
  const rows = new Map(now.journeys.map((j) => [j.id, j]));
  const old = new Map(was.journeys.map((j) => [j.id, j]));
  const accepted = (cell) => list(cell?.gaps).filter((gap) => gap.accepted !== undefined);
  const gates = (cell) => list(cell?.gaps).filter((gap) => gap.gate === true).length;
  // Counted once each, so an entry written twice closes nothing.
  const evidence = (cell) => new Set(list(cell?.covered).map((e) => `${e.file}\n${e.has ?? ''}`)).size + (cell?.manual === undefined ? 0 : 1);
  const says = (cell) => evidence(cell) + new Set(list(cell?.gaps).map((gap) => gap.what)).size;
  const more = (a, b) => Math.max(0, a - b);
  for (const [id, journey] of rows) {
    for (const layer of LAYERS) {
      const cell = journey.layers[layer];
      const before = old.get(id)?.layers?.[layer];
      const where = `journey ${id}, ${layer}`;
      const decided = [
        ...(cell.na !== undefined && cell.na !== before?.na ? [{ said: '"na"', by: cell.by }] : []),
        ...accepted(cell)
          .filter((gap) => !accepted(before).some((g) => g.accepted === gap.accepted))
          .map((gap) => ({ said: `"accepted" (${gap.what})`, by: gap.by })),
      ];
      for (const { said } of decided.filter((d) => d.by === undefined)) report(`${where}: a new ${said} is a decision — "by" says who took it and on which day`, false);
      // `na` is said of the whole cell, so it takes the place of whatever was there.
      const isNa = cell.na !== undefined;
      if (!isNa && says(cell) < says(before)) {
        report(`${where}: ${says(before)} things were said in "covered", "gaps" and "manual", and now ${says(cell)} — each gap that is closed has an entry of its own in "covered" (with "has"), and evidence that is gone leaves a gap`);
      }
      const gone = more(gates(before), gates(cell));
      const answered = more(evidence(cell), evidence(before)) + more(accepted(cell).length, accepted(before).length);
      if (!isNa && gone > answered) report(`${where}: ${gone} "gate" gone, and ${answered} new in "covered" or "accepted" to answer for it`);
      else if (gone > 0 && seats.length === 0) report(`${where}: ${gone} "gate" gone, and what this pull request changes asks for no review seat, so nobody sees whether the gap is closed`);
    }
  }
  for (const id of old.keys()) if (!rows.has(id)) report(`journey ${id}: dropped from the table`);
  for (const { dir, suffix } of was.mustPlace) {
    if (!now.mustPlace.some((e) => e.dir === dir && suffix.endsWith(e.suffix))) report(`mustPlace ${dir}: files ending in ${suffix} are no longer looked at`);
  }
  return out;
}

/**
 * Every gap of the table, in its order, as `[{ journey, name, layer, what, task, accepted, gate }]`:
 * `journey` is the id, `gate` a boolean, and of `task` and `accepted` one is undefined.
 */
export function openGaps(data) {
  return list(data?.journeys).flatMap((journey) =>
    LAYERS.flatMap((layer) =>
      list(journey?.layers?.[layer]?.gaps).map((gap) => ({
        journey: journey.id,
        name: journey.name,
        layer,
        what: gap?.what,
        task: gap?.task,
        accepted: gap?.accepted,
        gate: gap?.gate === true,
      })),
    ),
  );
}

/** The checkout, as lintJourneys looks into it. */
export const checkout = {
  fileText(rel) {
    try {
      return readRepoFile(rel);
    } catch {
      return undefined; // not there, or a directory
    }
  },
  listDir(rel) {
    try {
      return readdirSync(path.join(REPO_ROOT, rel), { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name)
        .sort();
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  },
};

/** The parsed table, or undefined when the checkout has none. Throws when it is not JSON. */
export function readJourneys() {
  let text;
  try {
    text = readRepoFile(JOURNEYS_STATE);
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
  return JSON.parse(text);
}

/** The ids a gap's `task` can name. Throws when the stage file is missing or fails its own guard. */
function stageQueueIds() {
  let reason;
  try {
    const stage = readStage();
    if (stage !== undefined && lintStage(stage).length === 0) return queueItems(stage).map((i) => i.id);
    reason = stage === undefined ? 'the file is missing' : 'it fails its own guard';
  } catch (err) {
    reason = err.message;
  }
  throw new Error(`${STAGE_STATE}: ${reason}, so the tasks of the gaps cannot be looked up: get node scripts/guards/stage-ledger.mjs green first`);
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--base');
  const base = at >= 0 ? args[at + 1] : undefined;
  if (at >= 0 && !base) {
    console.error('usage: journeys.mjs [--base <git ref> [--allow-raise]]');
    process.exit(2);
  }
  let journeys;
  let queueIds;
  const problems = [];
  try {
    journeys = readJourneys();
    if (journeys === undefined) problems.push(`${JOURNEYS_STATE}: the file is missing (a missing sample is not a pass)`);
  } catch (err) {
    problems.push(`${JOURNEYS_STATE}: ${err.message}`);
  }
  try {
    queueIds = stageQueueIds();
  } catch (err) {
    problems.push(err.message);
  }
  if (problems.length === 0) problems.push(...lintJourneys(journeys, { queueIds, ...checkout }));
  if (problems.length === 0 && base) {
    // Where this branch left the base, so that what the base did since is not read as undone here.
    // In CI that is the base itself (the merge commit's first parent). A ref that does not resolve
    // is not a base without the file.
    const from = git(['merge-base', base, 'HEAD'])?.trim();
    const changed = from && git(['diff', '--name-only', '-z', from]);
    if (changed === undefined) {
      problems.push(`cannot read the base ${base}, so the table is not compared with it`);
    } else {
      const { seats } = route(readMap(), changed.split('\0').filter(Boolean));
      const baseText = git(['show', `${from}:${JOURNEYS_STATE}`]);
      for (const { line, allowed } of baseText === undefined ? [] : tableChanges(JSON.parse(baseText), journeys, seats)) {
        if (allowed && args.includes('--allow-raise')) console.log(`journeys: ${line} (allowed: ratchet-raise label)`);
        else problems.push(`${JOURNEYS_STATE}: ${line}`);
      }
    }
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(`journeys: ${p}`);
    process.exit(1);
  }
  const gaps = openGaps(journeys);
  console.log(`journeys: OK${base ? ` against ${base}` : ''} — ${journeys.journeys.length} journeys, ${gaps.length} open gaps (${gaps.filter((g) => g.gate).length} before the next host upgrade)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
