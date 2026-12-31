#!/usr/bin/env node
// scripts/guards/stage-ledger.mjs — what the current stage promised is data with an owner and a
// task, not prose somebody has to remember (docs/runbooks/dev-loop.md §5). On 2026-12-23 a replan
// found that three of the stage's exit criteria (RS2, RS3, RS4) had had no owner and no task in any
// queue for weeks. Every check was green, because an exit criterion was a sentence in
// docs/STATUS.md and nothing read it. docs/state/stage.json holds them as rows, and a row with a
// missing field fails here:
//
//   stage          schema 1; the stage has an id, a name, a start date and a source.
//   exits          every exit criterion says what it is, who owns it (a lane of this file, or one
//                  of OWNER_ROLES) and how it is verified, and names what will bring it about:
//                  tasks that are in a lane's queue, a number read from the legacy table
//                  (`measure`), or what a person does (`manual`). One that is met says its evidence.
//   inputs         what the stage took in (a design draft, a round of findings) is either covered
//                  by queue items or says why nothing is done about it (`declined`).
//   lanes          queue items have an id that scripts/claims.mjs can find in a pull request title
//                  or claim line, unique over all lanes; what they wait for (`needs`, `needsTag`)
//                  exists, and nothing waits for itself in a circle. A handover page an item names
//                  (`brief`) is a file of the repository of at most BRIEF_LIMIT characters, and
//                  is gone once the item is merged: the field, and against a base the file as
//                  well; the design it names (`design`) is a file of
//                  the repository. An item that a real-model run still has to look at, merged or
//                  not, says since when and which run it waits for (`awaitsReal`); the patrol
//                  reports the ones that wait too long.
//   frozen exits   against a base (`--base <ref>`), no exit is added or dropped, and neither what
//                  an exit is (`what`) nor how it is verified (`verify`) is reworded: a stage does
//                  not get to change what it is measured by. Who owns an exit and which tasks bring
//                  it about may change; that is planning. A reviewed change carries the
//                  `ratchet-raise` label (`--allow-raise`), as scripts/guards/loop-ledger.mjs. So
//                  does the move to a new stage (another `stage.id`), which sets its own exits.
//
// No dependencies (the `guards` job does not install any). Nothing here passes on an empty sample:
// a missing file, no exits or no queued work is a failure.
//
// Run: node scripts/guards/stage-ledger.mjs [--base <git ref> [--allow-raise]]
// (also part of `pnpm ci:guards`).
import { pathToFileURL } from 'node:url';
import { git, isDay, readRepoFile, utcDay } from './loop-ledger.mjs';

export const STAGE_STATE = 'docs/state/stage.json';
/** Who can own an exit besides a lane of the file (docs/runbooks/dev-loop.md §2). */
export const OWNER_ROLES = ['协调线程', '维护者', '合并线程'];
/** The numbers scripts/loop-health.mjs can read for an exit: open P2 rows, P3 rows 阶段内处理. */
export const MEASURES = ['open-p2', 'in-stage'];
/** The most characters a handover page (`brief`) has: it holds what is in no ledger, not a second plan. */
export const BRIEF_LIMIT = 6000;

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const filled = (v) => typeof v === 'string' && v.trim() !== '';
const list = (v) => (Array.isArray(v) ? v : []);
const isPullNumber = (n) => Number.isInteger(n) && n > 0;

/**
 * Whether `id` is a form that claims are recognised by: a legacy number as `itemId` of
 * scripts/claims.mjs writes it, `C-NNN`, or a task token — capitals and a number (`RS3`, `GO19a`)
 * or a word with a hyphen (`GO19-0`, `console-7a`, `pi-1.11.0`). A short token such as `A2` is
 * refused: pull request titles use such names for other things.
 */
export function isItemId(id) {
  if (typeof id !== 'string') return false;
  if (/^遗留 [1-9]\d{0,3}$/.test(id)) return true;
  if (/^c-\d+$/i.test(id)) return /^C-\d{3}$/.test(id);
  return /^[A-Z]{2,}\d+[a-z]?$/.test(id) || /^[A-Za-z][A-Za-z0-9.]*(-[A-Za-z0-9.]+)+$/.test(id);
}

/** Every queue item of every lane, in queue order, each with the `lane` it is in. */
export function queueItems(stage) {
  const lanes = isObject(stage?.lanes) ? Object.entries(stage.lanes) : [];
  return lanes.flatMap(([lane, l]) => list(l?.queue).map((item) => ({ ...(isObject(item) ? item : {}), lane })));
}

/** The ids of one circle of `needs` (`[a, b, a]`), or undefined when there is none. */
export function needsCycle(items) {
  const needs = new Map(items.map((i) => [i.id, list(i.needs)]));
  const done = new Set();
  const walk = (id, path) => {
    if (path.includes(id)) return [...path.slice(path.indexOf(id)), id];
    if (done.has(id)) return undefined;
    for (const next of needs.get(id) ?? []) {
      const cycle = walk(next, [...path, id]);
      if (cycle) return cycle;
    }
    done.add(id);
    return undefined;
  };
  for (const id of needs.keys()) {
    const cycle = walk(id, []);
    if (cycle) return cycle;
  }
  return undefined;
}

/**
 * Problems of the parsed docs/state/stage.json as printable lines; `[]` means it is clean.
 * `fileText(path)` gives a repository file's text, undefined when there is none; without it the
 * handover pages (`brief`) and the designs (`design`) are not looked up. The guard passes it.
 * `today` is a UTC day.
 */
export function lintStage(stage, { fileText, today = utcDay(Date.now()) } = {}) {
  const problems = [];
  const need = (ok, message) => ok || problems.push(`${STAGE_STATE}: ${message}`);

  need(stage?.schema === 1, '"schema" must be 1');
  for (const key of ['id', 'name', 'source']) need(filled(stage?.stage?.[key]), `"stage.${key}" must not be empty`);
  need(isDay(stage?.stage?.since), '"stage.since" must be a YYYY-MM-DD date');

  // Lanes first: exits and inputs refer to their items.
  const lanes = isObject(stage?.lanes) ? stage.lanes : {};
  const items = queueItems(stage);
  need(items.length > 0, 'at least one lane needs a non-empty "queue" (an empty sample is not a pass)');
  for (const [id, lane] of Object.entries(lanes)) {
    need(filled(lane?.name), `lane ${id}: "name" must not be empty`);
    need(Array.isArray(lane?.queue), `lane ${id}: "queue" must be a list of items`);
  }
  const ids = new Set(items.map((i) => i.id));
  const lintFile = (where, key, file, limit = Infinity) => {
    const inRepo = typeof file === 'string' && /^[\w.-]+(\/[\w.-]+)*$/.test(file) && !file.split('/').includes('..');
    need(inRepo, `${where}: "${key}" must be the path of a file in this repository, not ${JSON.stringify(file)}`);
    if (!inRepo || !fileText) return;
    const text = fileText(file);
    const length = [...(text ?? '')].length;
    need(text !== undefined, `${where}: its ${key} ${file} is not a file of the repository`);
    need(length <= limit, `${where}: its ${key} ${file} has ${length} characters, more than the ${limit} of a one-page handover`);
  };
  const laneOf = new Map();
  for (const item of items) {
    const where = `lane ${item.lane}, item ${JSON.stringify(item.id)}`;
    if (!isItemId(item.id)) {
      need(false, `${where}: an id is 「遗留 <n>」, C-NNN, or a task token such as RS3, GO19-0 or console-7a — a form that scripts/claims.mjs finds in a pull request`);
    } else {
      need(!laneOf.has(item.id), `${where}: the id is already in lane ${laneOf.get(item.id)}`);
      laneOf.set(item.id, item.lane);
    }
    need(filled(item.what), `${where}: "what" must not be empty`);
    need(item.needs === undefined || Array.isArray(item.needs), `${where}: "needs" must be a list of queue item ids`);
    for (const id of list(item.needs)) need(ids.has(id), `${where}: needs ${JSON.stringify(id)}, which is in no lane's queue`);
    need(item.needsTag === undefined || /^v\d+\.\d+\.\d+$/.test(item.needsTag), `${where}: "needsTag" must look like vX.Y.Z`);
    for (const key of ['pr', 'mergedIn']) {
      need(item[key] === undefined || isPullNumber(item[key]), `${where}: "${key}" must be a pull request number when given`);
    }
    // The page is for the thread that takes the item over; after the merge it only drifts from the code.
    if (item.brief !== undefined && item.mergedIn !== undefined) need(false, `${where}: is merged, so delete its handover page and drop "brief"`);
    else if (item.brief !== undefined) lintFile(where, 'brief', item.brief, BRIEF_LIMIT);
    if (item.design !== undefined) lintFile(where, 'design', item.design);
    if (item.awaitsReal !== undefined) {
      const { since, round, ...rest } = isObject(item.awaitsReal) ? item.awaitsReal : {};
      need(
        isDay(since) && filled(round) && Object.keys(rest).length === 0,
        `${where}: "awaitsReal" is { since, round }: the YYYY-MM-DD day it began to wait for a real-model run, and which run that is`,
      );
      // The patrol counts the days from it, so a mistyped year would keep the item quiet.
      need(!isDay(since) || since <= today, `${where}: it waits for a real-model run since ${since}, which is after today (${today})`);
    }
  }
  const cycle = needsCycle(items);
  need(!cycle, `"needs" go in a circle, so none of these can start: ${cycle?.join(' -> ')}`);

  /** The tasks an exit or an input names: `true` when there is at least one. */
  const covered = (where, tasks) => {
    need(tasks === undefined || Array.isArray(tasks), `${where}: "tasks" must be a list of queue item ids`);
    for (const id of list(tasks)) need(ids.has(id), `${where}: task ${JSON.stringify(id)} is in no lane's queue, so nobody is going to do it`);
    return list(tasks).length > 0;
  };
  const unique = (kind, rows) => {
    const seen = new Set();
    for (const row of rows) {
      need(filled(row?.id), `every ${kind} needs an "id"`);
      need(!seen.has(row?.id), `${kind} ${row?.id}: the id is used twice`);
      seen.add(row?.id);
    }
  };

  const exits = list(stage?.exits);
  need(exits.length > 0, '"exits" must list at least one exit criterion (an empty sample is not a pass)');
  unique('exit', exits);
  for (const exit of exits) {
    const where = `exit ${exit?.id}`;
    for (const key of ['what', 'owner', 'verify']) need(filled(exit?.[key]), `${where}: "${key}" must not be empty`);
    if (filled(exit?.owner)) {
      need(
        Object.hasOwn(lanes, exit.owner) || OWNER_ROLES.includes(exit.owner),
        `${where}: owner ${JSON.stringify(exit.owner)} is neither a lane of this file nor one of ${OWNER_ROLES.join(' / ')}`,
      );
    }
    need(['open', 'met'].includes(exit?.state), `${where}: "state" must be open or met`);
    need(exit?.state !== 'met' || filled(exit.evidence), `${where}: an exit that is met says its "evidence"`);
    need(exit?.measure === undefined || MEASURES.includes(exit.measure), `${where}: "measure" must be one of ${MEASURES.join(' / ')}`);
    const tasks = covered(where, exit?.tasks);
    need(
      tasks || exit?.measure !== undefined || filled(exit?.manual),
      `${where}: nothing brings it about — name the "tasks" in a lane's queue, a "measure", or what a person does ("manual")`,
    );
  }

  need(stage?.inputs === undefined || Array.isArray(stage.inputs), '"inputs" must be a list when given');
  const inputs = list(stage?.inputs);
  unique('input', inputs);
  for (const input of inputs) {
    const where = `input ${input?.id}`;
    // A review verdict names the input it was judged against (`ref=<id>`, scripts/pr-gate.mjs).
    need(/^[\w.-]+$/.test(input?.id ?? ''), `${where}: an input id is a token a verdict line can carry (letters, digits, "_", "." and "-")`);
    for (const key of ['what', 'source']) need(filled(input?.[key]), `${where}: "${key}" must not be empty`);
    const tasks = covered(where, input?.tasks);
    need(tasks || filled(input?.declined), `${where}: name the "tasks" that cover it, or say in "declined" why nothing is done about it`);
  }
  return problems;
}

/**
 * How the head changed what the base's stage is measured by, as printable lines; `[]` when it did
 * not. A head in another stage is one line: its exits are its own, the move is the change.
 */
export function exitChanges(base, head) {
  // Another stage has other exits, so the move itself is what gets reviewed.
  if (base?.stage?.id !== head?.stage?.id) return [`the stage changes from "${base?.stage?.id}" to "${head?.stage?.id}"`];
  const before = new Map(list(base?.exits).map((e) => [e?.id, e]));
  const after = new Map(list(head?.exits).map((e) => [e?.id, e]));
  const reworded = (key) => [...after].filter(([id, e]) => before.has(id) && before.get(id)?.[key] !== e?.[key]).map(([id]) => `the "${key}" of exit ${id} is reworded`);
  return [
    ...[...before.keys()].filter((id) => !after.has(id)).map((id) => `exit ${id} is dropped`),
    ...[...after.keys()].filter((id) => !before.has(id)).map((id) => `exit ${id} is added`),
    ...reworded('what'),
    ...reworded('verify'),
  ];
}

/**
 * Handover pages (`brief`) that an item of the base's stage names, none of the head's does, and that
 * are still files (`fileText`): the field was dropped and the page forgotten. A page that no item
 * names yet is the author's, waiting for the merge thread to fill the field in.
 */
export function leftBriefs(base, head, fileText) {
  const named = new Set(queueItems(head).map((i) => i.brief));
  return queueItems(base)
    .filter((i) => typeof i.brief === 'string' && !named.has(i.brief) && fileText(i.brief) !== undefined)
    .map((i) => `no item names ${i.brief} any more, the handover page of ${JSON.stringify(i.id)}: delete the file`);
}

/** The parsed stage file, or undefined when the checkout has none. Throws when it is not JSON. */
export function readStage() {
  let text;
  try {
    text = readRepoFile(STAGE_STATE);
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
  return JSON.parse(text);
}

/** The text of a file of the checkout, or undefined when there is none. */
function fileText(rel) {
  try {
    return readRepoFile(rel);
  } catch {
    return undefined; // not there, or a directory
  }
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--base');
  const base = at >= 0 ? args[at + 1] : undefined;
  if (at >= 0 && !base) {
    console.error('usage: stage-ledger.mjs [--base <git ref> [--allow-raise]]');
    process.exit(2);
  }

  let stage;
  const problems = [];
  try {
    stage = readStage();
    if (stage === undefined) problems.push(`${STAGE_STATE}: the file is missing (a missing sample is not a pass)`);
    else problems.push(...lintStage(stage, { fileText }));
  } catch (err) {
    problems.push(`${STAGE_STATE}: ${err.message}`);
  }
  if (problems.length === 0 && base) {
    // A ref that does not resolve is not a base without the file.
    if (git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]) === undefined) {
      problems.push(`cannot read the base ${base}, so the exits are not compared with it`);
    } else {
      // Not on the base yet (the PR that adds the file): nothing to compare with.
      const baseText = git(['show', `${base}:${STAGE_STATE}`]);
      const baseStage = baseText === undefined ? undefined : JSON.parse(baseText);
      if (baseStage) problems.push(...leftBriefs(baseStage, stage, fileText));
      for (const change of baseStage === undefined ? [] : exitChanges(baseStage, stage)) {
        const line = `${STAGE_STATE}: ${change}`;
        if (args.includes('--allow-raise')) console.log(`stage-ledger: ${line} (allowed: ratchet-raise label)`);
        else problems.push(`${line} — what a stage is measured by is frozen; a reviewed change, or the move to the next stage, carries the ratchet-raise label`);
      }
    }
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(`stage-ledger: ${p}`);
    process.exit(1);
  }
  const items = queueItems(stage);
  const merged = items.filter((i) => i.mergedIn !== undefined).length;
  console.log(
    `stage-ledger: OK${base ? ` against ${base}` : ''} — ${stage.stage.name}: ${stage.exits.length} exits, ${list(stage.inputs).length} inputs, ${items.length} items in ${Object.keys(stage.lanes).length} lanes (${merged} merged)`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
