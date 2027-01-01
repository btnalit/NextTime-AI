#!/usr/bin/env node
// scripts/guards/loop-ledger.mjs — the development loop's own state is checked by a machine, not
// remembered by an agent (docs/runbooks/dev-loop.md §5). Three things, all read from the checkout:
//
//   legacy table   docs/STATUS.md §4: every row has five cells (an unescaped `|` inside a cell
//                  splits it), ids are integers in ascending order, the level is one of the known
//                  ones, the status starts with a known state, and a P3 registered from
//                  `legacy.tierRequiredFromId` on that is still open says which tier it is in:
//                  「开放（阶段内处理…）」 or 「开放（挂起 YYYY-MM-DD：<理由>）」. Against a base
//                  (`--base <ref>`) a row that becomes parked in the change, or was parked with a
//                  date on the base, carries that date: the day it went into the parked tier, from
//                  which `legacy.parkedExpiryDays` count (docs/runbooks/dev-loop.md §4 item 7).
//   doc budgets    each file in `docBudgets` is no larger than its ceiling. Against a base
//                  (`--base <ref>`) a ceiling only goes down; a reviewed raise carries the
//                  `ratchet-raise` label (`--allow-raise`), as scripts/guards/ratchet-shrinks.mjs.
//   host steps     docs/runbooks/release.md §3: every section from
//                  `release.hostStepTagFromSection` on opens with one line saying when its host
//                  step happens and whether the maintainer has to be there, so that
//                  scripts/host-upgrade-brief.mjs can sort the sections of an upgrade:
//                  「> 主机步骤：无｜窗口前｜窗口内｜应用后[、…]；维护者本人：是｜否」.
//                  When what the upgrade does to an installation depends on a variable that
//                  installation sets, the line ends with 「；主机配置依赖：<变量名>[、…]」 and
//                  host-upgrade-brief turns it into a read-only check. From
//                  `release.hostConfigDepFromSection` on, a section that says 「主机步骤：无」 but
//                  names a host configuration variable (see hostConfigNames) or talks about 「别的安装」 must carry that tag, and every name in a tag
//                  must be such a variable.
//   loop state     docs/state/loop.json is well-formed, and the host version it names is a
//                  release tag no newer than this checkout's version.
//   release freeze while `release.freeze` names a version (dev-loop §6), the prerequisites of that
//                  release are fixed: an open row marked 「发版前必须关闭」 is a P1 or is listed in
//                  `release.freeze.legacy`, and every listed id is a row of the table.
//                  `scripts/pr-gate.mjs release` checks the other half: every listed task merged.
//
// Rows that broke a rule before the guard existed are listed in `legacy.grandfathered`
// (id -> rule). The list only shrinks: an entry whose row no longer breaks its rule, or is no
// longer in the table, fails the guard until it is removed.
//
// No dependencies (the `guards` job does not install any). Nothing here passes on an empty
// sample: a missing §4, a table with no rows or a missing budgeted file is a failure.
//
// Run: node scripts/guards/loop-ledger.mjs [--base <git ref> [--allow-raise]] [--require-tags]
// (also part of `pnpm ci:guards`).
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const LOOP_STATE = 'docs/state/loop.json';
export const STATUS = 'docs/STATUS.md';
export const STATUS_HISTORY = 'docs/status-history.md';
export const RELEASE_MD = 'docs/runbooks/release.md';

export const LEVELS = ['P1', 'P2', 'P3', '功能缺口', '—'];
/** Status prefix -> state. Longer prefixes first: 「已关闭」 before 「关闭」. */
const STATES = [
  ['部分关闭', 'partial'],
  ['待主机', 'awaiting_host'],
  ['已接受', 'accepted'],
  ['已关闭', 'closed'],
  ['已撤销', 'closed'],
  ['关闭', 'closed'],
  ['开放', 'open'],
];
/** States that still count as open work. `accepted` is a decision, `closed` is done. */
const OPEN_STATES = ['open', 'partial', 'awaiting_host'];

/** Cells of one Markdown table row: split on `|`, except an escaped `\|`. */
export function splitRow(line) {
  const cells = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && line[i + 1] === '|') {
      cur += '\\|';
      i++;
    } else if (line[i] === '|') {
      cells.push(cur);
      cur = '';
    } else cur += line[i];
  }
  cells.push(cur);
  return cells.slice(1, -1).map((c) => c.trim());
}

/** The legacy row a line is (`| <digits> | …`), or undefined. */
function legacyRow(text, at) {
  if (!/^\| *\d+ *\|/.test(text)) return undefined;
  const cells = splitRow(text);
  return { line: at + 1, id: Number(cells[0]), cells, level: cells[2] ?? '', status: cells.at(-1) ?? '' };
}

/**
 * Rows of the legacy table: the lines starting `| <digits> |` between the 「遗留清单」 heading and
 * the next `## ` heading. Throws when the section is missing.
 */
export function parseLegacyTable(statusMd) {
  const lines = statusMd.split('\n');
  const start = lines.findIndex((l) => /^## .*遗留清单/.test(l));
  if (start < 0) throw new Error(`${STATUS}: no "## … 遗留清单" section`);
  const rows = [];
  for (let i = start + 1; i < lines.length && !/^## /.test(lines[i]); i++) {
    const row = legacyRow(lines[i], i);
    if (row) rows.push(row);
  }
  return rows;
}

/** Every legacy row of STATUS_HISTORY, where closed rows are moved to, under whatever heading. */
export const closedLegacyRows = (historyMd) => historyMd.split('\n').map(legacyRow).filter(Boolean);

/** The state a status cell starts with (leading bold markers ignored), or undefined. */
export function rowState(status) {
  const s = status.replace(/^\*+/, '');
  for (const [prefix, state] of STATES) {
    // 「开放·推迟」 and the like are a different word, not 「开放」.
    if (s.startsWith(prefix) && s[prefix.length] !== '·') return state;
  }
  return undefined;
}

// 「开放（挂起：<理由>」 or, with the day the row went into the parked tier,
// 「开放（挂起 YYYY-MM-DD：<理由>」 (docs/runbooks/dev-loop.md §4 item 7).
const PARKED = /^开放（挂起(?: (\d{4}-\d{2}-\d{2}))?：[^）\s]/;

/** Whether `YYYY-MM-DD` names a day of the calendar (no 02-30). */
export const isDay = (d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/** `in_stage`, `parked` or undefined, from 「开放（阶段内处理…」 / 「开放（挂起[ YYYY-MM-DD]：<理由>」. */
export function rowTier(status) {
  const s = status.replace(/^\*+/, '');
  if (/^开放（阶段内处理/.test(s)) return 'in_stage';
  const m = PARKED.exec(s);
  if (m && (m[1] === undefined || isDay(m[1]))) return 'parked';
  return undefined;
}

/** The day a parked row went into the parked tier (`YYYY-MM-DD`), or undefined when it says none. */
export function parkedSince(status) {
  if (rowTier(status) !== 'parked') return undefined;
  return PARKED.exec(status.replace(/^\*+/, ''))[1];
}

/**
 * A finding registered before anyone could tell its tier (dev-loop.md §4 item 2): written as a
 * parked row so that this guard accepts it, but no decision has parked it, so it has no date to
 * show and does not expire; loop-health reports it until it has a tier.
 */
export const isUntriaged = (status) => /^开放（挂起(?: \d{4}-\d{2}-\d{2})?：待分档/.test(status.replace(/^\*+/, ''));

/** Still open work. A status with no known state (a grandfathered row) counts as open. */
export const isOpenRow = (row) => OPEN_STATES.includes(rowState(row.status) ?? 'open');

/** Whether a row carries the release-blocker mark (docs/runbooks/release.md §1 item 4). */
export function isReleaseBlocker(row) {
  return isOpenRow(row) && row.cells.join(' ').includes('发版前必须关闭');
}

/**
 * Where a finding can come up (docs/runbooks/dev-loop.md §4 item 2), and whether the pull request
 * that brought it was merged by then: the verification that should have stopped it had passed.
 */
export const FOUND_IN = { 评审: 'before', CI: 'before', staging: 'after', 真实模型: 'after', 主机: 'after', 巡检: 'after', 使用: 'after' };
const FOUND = /（发现于 *([^）]*)）$/;

/** What a row says of where and when it was found, `{ layer, day }`: 「…（发现于 <layer> YYYY-MM-DD）」 ends its item cell. */
export function foundIn(row) {
  const [, layer, day] = /^(\S+) (\d{4}-\d{2}-\d{2})$/.exec(FOUND.exec(row.cells[1] ?? '')?.[1] ?? '') ?? [];
  return Object.hasOwn(FOUND_IN, layer ?? '') && isDay(day) ? { layer, day } : undefined;
}

/** Rule violations of one row: `[{ id, rule, message }]`; `today` is a UTC day. */
function rowViolations(row, legacy, today) {
  const out = [];
  const add = (rule, message) => out.push({ id: row.id, rule, message });
  if (row.cells.length !== 5) {
    add('cells', `${row.cells.length} cells, expected 5 — escape a "|" inside a cell as "\\|"`);
    return out; // the other cells cannot be trusted
  }
  if (!LEVELS.includes(row.level)) add('level', `level "${row.level}" is not one of ${LEVELS.join(' / ')}`);
  const state = rowState(row.status);
  if (!state) {
    add('state', `status must start with one of ${STATES.map(([p]) => p).join(' / ')}`);
  } else if (
    state === 'open' &&
    row.level === 'P3' &&
    row.id >= legacy.tierRequiredFromId &&
    !rowTier(row.status)
  ) {
    add('tier', 'an open P3 says its tier: 「开放（阶段内处理…）」 or 「开放（挂起 YYYY-MM-DD：<理由>）」');
  }
  // Older rows need not say it; one that does says it in this form, or the patrol would not count it.
  const found = foundIn(row);
  if ((row.id >= legacy.foundRequiredFromId || FOUND.test(row.cells[1])) && !found) {
    add('found', `the item cell ends with where and when it was found: 「（发现于 <${Object.keys(FOUND_IN).join(' / ')}> YYYY-MM-DD）」`);
  } else if (found?.day > today) {
    // Counted by its day, it would be in no window until then.
    add('found', `found on ${found.day}, which is still to come (UTC)`);
  }
  return out;
}

/** Legacy-table problems as printable lines; `[]` means the table is clean. */
export function lintLegacy(rows, legacy, today = new Date().toISOString().slice(0, 10)) {
  if (rows.length === 0) return ['legacy table: no rows found (an empty sample is not a pass)'];
  const problems = [];
  const grandfathered = new Map(Object.entries(legacy.grandfathered ?? {}).map(([k, v]) => [Number(k), v]));
  const used = new Set();
  let previous = 0;
  for (const row of rows) {
    if (!(row.id > previous)) {
      problems.push(`legacy ${row.id} (line ${row.line}): ids ascend and are unique; this one follows ${previous}`);
    }
    previous = Math.max(previous, row.id);
    for (const v of rowViolations(row, legacy, today)) {
      if (grandfathered.get(v.id) === v.rule) used.add(v.id);
      else problems.push(`legacy ${v.id} (line ${row.line}): ${v.message}`);
    }
  }
  for (const [id, rule] of grandfathered) {
    if (!used.has(id)) {
      problems.push(
        `legacy.grandfathered["${id}"] = "${rule}": the row no longer breaks that rule or has left the table — remove the entry (the list only shrinks)`,
      );
    }
  }
  return problems;
}

/**
 * Parked rows that should say since when, read against the base's table: a row that is parked in
 * the head without a date although it is new, was not parked on the base (registered parked,
 * moved there from 阶段内处理, triaged from 待分档 or from no tier), or was parked with a date
 * there. Rows that were parked without a date before the rule are the merge thread's to fill in
 * (loop-health lists them); the guard only sees to it that no change adds one more.
 */
export function lintParkedDates(baseRows, headRows) {
  const base = new Map(baseRows.map((r) => [r.id, r]));
  const problems = [];
  for (const row of headRows) {
    if (rowTier(row.status) !== 'parked' || isUntriaged(row.status) || parkedSince(row.status)) continue;
    const before = base.get(row.id);
    const wasParked = before !== undefined && rowTier(before.status) === 'parked' && !isUntriaged(before.status);
    if (wasParked && !parkedSince(before.status)) continue;
    problems.push(
      `legacy ${row.id} (line ${row.line}): ${wasParked ? 'keeps' : 'becomes parked in this change, so it says'} the day it went into the parked tier: 「开放（挂起 YYYY-MM-DD：<理由>）」 (dev-loop.md §4 item 7)`,
    );
  }
  return problems;
}

/** `### 3.N title` sections of release.md: `[{ n, title, body }]`, body up to the next heading. */
export function releaseSections(md) {
  const out = [];
  let fenced = false; // a `# comment` inside a code block is not a heading
  for (const line of md.split('\n')) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    const m = fenced ? null : /^### 3\.(\d+) (.*)$/.exec(line);
    if (m) {
      out.push({ n: Number(m[1]), title: m[2].trim(), body: [] });
    } else if (!fenced && /^##? /.test(line)) {
      out.push(undefined); // a higher heading ends the section before it
    } else if (out.at(-1)) out.at(-1).body.push(line);
  }
  return out.filter(Boolean).map((s) => ({ ...s, body: s.body.join('\n') }));
}

const HOST_STEPS = ['无', '窗口前', '窗口内', '应用后'];

const CONFIG_VAR = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

/**
 * The host-step line a section opens with: `{ host: ['窗口前', …], maintainer: boolean,
 * configDeps: ['GATE_SSH_POLICY_FILE', …] }`, or undefined when the first line of the body is not a
 * well-formed one. 「无」 stands alone; the 「主机配置依赖」 part is optional.
 */
export function hostStepTag(body) {
  const first = body.split('\n').find((l) => l.trim() !== '') ?? '';
  const m = /^> 主机步骤：([^；]+)；维护者本人：(是|否)(?:；主机配置依赖：([^；]+?))?\s*$/.exec(first);
  if (!m) return undefined;
  const host = m[1].split('、').map((h) => h.trim());
  if (!host.every((h) => HOST_STEPS.includes(h)) || new Set(host).size !== host.length) return undefined;
  if (host.includes('无') && (host.length > 1 || m[2] === '是')) return undefined;
  const configDeps = m[3] === undefined ? [] : m[3].split('、').map((v) => v.trim());
  if (!configDeps.every((v) => CONFIG_VAR.test(v)) || new Set(configDeps).size !== configDeps.length) return undefined;
  return { host, maintainer: m[2] === '是', configDeps };
}

/**
 * Names of host configuration variables: the keys .env.example sets (commented-out ones too), the
 * ones docker-compose.yml sets or interpolates, the keys scripts/host-env-init.sh writes into the
 * host's secrets/*.env (`echo "NAME=…"`), and `release.hostConfigNames` from docs/state/loop.json
 * for variables a host sets by hand in those files. Only names with an underscore count: a single
 * word such as `PORT` would match too much prose.
 */
export function hostConfigNames(envExample, compose, envInit = '', extra = []) {
  const names = new Set(extra);
  for (const m of envExample.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)) names.add(m[1]);
  for (const m of compose.matchAll(/^\s+(?:-\s+)?([A-Z][A-Z0-9_]*)(?::|=)/gm)) names.add(m[1]);
  for (const m of compose.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)) names.add(m[1]);
  for (const m of envInit.matchAll(/\becho\s+["']?([A-Z][A-Z0-9_]*)=/g)) names.add(m[1]);
  return new Set([...names].filter((n) => CONFIG_VAR.test(n)));
}

/**
 * Host-config tags that are missing or wrong: a tag (in any section) naming something that is not
 * a host configuration variable, or, from section `from` on, 「主机步骤：无」 with no tag in a
 * section that names one in backticks or talks about 「别的安装」.
 */
export function lintConfigDeps(md, from, known) {
  const problems = [];
  for (const s of releaseSections(md)) {
    const tag = hostStepTag(s.body);
    if (!tag) continue; // a missing host-step line is lintReleaseSections' to report
    // The names in a tag are checked in every section; the tag is required only from `from` on.
    for (const v of tag.configDeps.filter((v) => !known.has(v))) {
      problems.push(`${RELEASE_MD} §3.${s.n}: 主机配置依赖 names ${v}, which is not a host configuration variable (.env.example, docker-compose.yml, host-env-init.sh or release.hostConfigNames)`);
    }
    if (s.n < from || !tag.host.includes('无') || tag.configDeps.length > 0) continue;
    const named = [...new Set([...s.body.matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((m) => m[1]))].filter((v) => known.has(v));
    const others = s.body.includes('别的安装');
    if (named.length > 0 || others) {
      problems.push(
        `${RELEASE_MD} §3.${s.n}: says 主机步骤：无 but ${named.length > 0 ? `names host configuration ${named.join(', ')}` : 'talks about 别的安装'} — end the host-step line with "；主机配置依赖：<变量名>" so the upgrade brief checks it, or name the host step the check needs`,
      );
    }
  }
  return problems;
}

/** Sections numbered `from` or later that do not open with a host-step line. */
export function lintReleaseSections(md, from) {
  return releaseSections(md)
    .filter((s) => s.n >= from && !hostStepTag(s.body))
    .map((s) =>
      // A host-step line that only fails on its 主机配置依赖 part says so, not "add the line".
      hostStepTag(s.body.replace(/；主机配置依赖：[^\n]*/, ''))
        ? `${RELEASE_MD} §3.${s.n}: 主机配置依赖 lists upper-case variable names with an underscore, joined by 、, each once (e.g. "；主机配置依赖：GATE_SSH_POLICY_FILE")`
        : `${RELEASE_MD} §3.${s.n}: the section opens with its host-step line, e.g. "> 主机步骤：无；维护者本人：否" (steps: ${HOST_STEPS.join(' / ')}, several joined by 、)`,
    );
}

/** Budget problems as printable lines. `sizeOf(file)` returns bytes, or undefined when missing. */
export function lintBudgets(docBudgets, sizeOf) {
  const problems = [];
  for (const [file, budget] of Object.entries(docBudgets)) {
    const size = sizeOf(file);
    if (size === undefined) {
      problems.push(`${file}: budgeted file is missing`);
    } else if (size > budget.ceiling) {
      problems.push(
        `${file}: ${size} bytes is over its ceiling of ${budget.ceiling} — move finished material out (docs/runbooks/dev-loop.md §6), do not raise the ceiling`,
      );
    }
  }
  return problems;
}

/** Ceilings the head raised over the base, or dropped the budget of: `[{ file, base, head }]`. */
export function budgetRaises(baseBudgets, headBudgets) {
  const raises = [];
  for (const [file, budget] of Object.entries(baseBudgets ?? {})) {
    const head = headBudgets?.[file]?.ceiling;
    if (head === undefined || head > budget.ceiling) raises.push({ file, base: budget.ceiling, head });
  }
  return raises;
}

const isCount = (n) => Number.isInteger(n) && n >= 0;
const VERSION = /^v(\d+)\.(\d+)\.(\d+)$/;

/** -1 / 0 / 1 for two `vX.Y.Z` (or `X.Y.Z`) versions. */
export function compareVersions(a, b) {
  const parts = (v) => v.replace(/^v/, '').split('.').map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** Problems of `usage` in docs/state/loop.json (read by scripts/loop-usage.mjs), without the file's name. */
function lintUsage(usage) {
  const problems = [];
  const need = (ok, message) => ok || problems.push(message);
  for (const key of ['contextLine', 'overLineHours', 'loopSharePercentMax']) need(Number.isInteger(usage?.[key]) && usage[key] > 0, `"usage.${key}" must be a positive integer`);
  need(usage?.itemOverMedianPercent === null, '"usage.itemOverMedianPercent" must be null: nothing reads it until the line is drawn from two weeks of readings');
  const words = (v) => Array.isArray(v) && v.every((w) => typeof w === 'string' && w !== '');
  need(words(usage?.residentRoles) && usage.residentRoles.length > 0, '"usage.residentRoles" must list at least one role');
  const roles = Object.entries(usage?.allocation ?? {});
  need(roles.length > 0, '"usage.allocation" must have at least one role');
  for (const [role, models] of roles) {
    need(Object.keys(models ?? {}).length > 0 && Object.values(models).every(words), `"usage.allocation.${role}" must be { <model>: [<effort>, ...] }`);
  }
  return problems;
}

/** Shape problems of docs/state/loop.json as printable lines. */
export function lintConfig(cfg) {
  const problems = [];
  const need = (ok, message) => ok || problems.push(`${LOOP_STATE}: ${message}`);
  need(cfg?.schema === 1, '"schema" must be 1');
  need(VERSION.test(cfg?.host?.version ?? ''), '"host.version" must look like vX.Y.Z');
  need(
    /^\d{4}-\d{2}-\d{2}$/.test(cfg?.host?.appliedOn ?? '') && !Number.isNaN(Date.parse(cfg.host.appliedOn)),
    '"host.appliedOn" must be a YYYY-MM-DD date',
  );
  const cadence = cfg?.cadence ?? {};
  for (const key of ['hostLagRemindReleases', 'hostLagRemindDays', 'stalePrDays', 'reviewNoteWindowDays', 'actStreakDays', 'recordBatchesPerDayMax']) {
    need(isCount(cadence[key]) && cadence[key] > 0, `"cadence.${key}" must be a positive integer`);
  }
  need(
    cadence.mergeAuditDays === undefined || (isCount(cadence.mergeAuditDays) && cadence.mergeAuditDays > 0),
    '"cadence.mergeAuditDays" must be a positive integer when given',
  );
  need(
    cadence.stallAlarmIdleHours === undefined || (isCount(cadence.stallAlarmIdleHours) && cadence.stallAlarmIdleHours > 0),
    '"cadence.stallAlarmIdleHours" must be a positive integer when given',
  );
  need(
    cadence.unattendedHours === undefined || (isCount(cadence.unattendedHours) && cadence.unattendedHours > 0),
    '"cadence.unattendedHours" must be a positive integer when given',
  );
  need(
    cadence.awaitsRealDays === undefined || (isCount(cadence.awaitsRealDays) && cadence.awaitsRealDays > 0),
    '"cadence.awaitsRealDays" must be a positive integer when given',
  );
  // What the patrol compares GitHub against (dev-loop §7): a typo would read as a mismatch and an
  // empty check list as nothing to check.
  const repository = cfg?.repository;
  need(
    repository === undefined || ['public', 'private', 'internal'].includes(repository?.visibility),
    '"repository.visibility" must be public, private or internal',
  );
  need(
    repository === undefined ||
      (Array.isArray(repository?.requiredChecks) &&
        repository.requiredChecks.length > 0 &&
        repository.requiredChecks.every((c) => typeof c === 'string' && c !== '')),
    '"repository.requiredChecks" must list the check names main requires',
  );
  // Prefixes of loop-health's finding keys: an empty one would exempt every finding.
  need(
    Array.isArray(cadence.actStreakExempt) && cadence.actStreakExempt.every((k) => typeof k === 'string' && k.trim() !== ''),
    '"cadence.actStreakExempt" must be a list of finding-key prefixes (empty when none)',
  );
  const budgets = Object.entries(cfg?.docBudgets ?? {});
  need(budgets.length > 0, '"docBudgets" must list at least one file');
  for (const [file, b] of budgets) {
    need(
      isCount(b?.ceiling) && isCount(b?.target) && b.target <= b.ceiling,
      `"docBudgets.${file}" needs integer "target" <= "ceiling"`,
    );
  }
  const legacy = cfg?.legacy ?? {};
  for (const key of ['tierRequiredFromId', 'foundRequiredFromId', 'inStageWipCap', 'weeklyNewP3Soft']) {
    need(isCount(legacy[key]), `"legacy.${key}" must be a non-negative integer`);
  }
  need(isCount(legacy.parkedExpiryDays) && legacy.parkedExpiryDays > 0, '"legacy.parkedExpiryDays" must be a positive integer');
  // The windows of the three numbers the patrol reports (dev-loop §7).
  for (const key of ['speedDays', 'qualityDays']) {
    need(isCount(cfg?.goals?.[key]) && cfg.goals[key] > 0, `"goals.${key}" must be a positive integer`);
  }
  // Work that comes back and is never a queue item: a pull request that claims its id is not asked for one.
  need(
    cfg?.standingWork === undefined || (Array.isArray(cfg.standingWork) && cfg.standingWork.every((id) => /^[a-z]+(-[a-z]+)+$/.test(id))),
    '"standingWork" must list ids such as weekly-maintenance',
  );
  if (cfg?.usage !== undefined) problems.push(...lintUsage(cfg.usage).map((p) => `${LOOP_STATE}: ${p}`));
  for (const key of ['hostStepTagFromSection', 'hostConfigDepFromSection']) {
    need(isCount(cfg?.release?.[key]) && cfg.release[key] > 0, `"release.${key}" must be a positive integer`);
  }
  const floors = cfg?.release?.rollbackFloors;
  need(
    Array.isArray(floors) &&
      floors.every((f) => /^v\d+\.\d+\.\d+$/.test(f?.version ?? '') && typeof f.what === 'string' && f.what.trim() !== '') &&
      new Set(floors.map((f) => f.version)).size === floors.length,
    '"release.rollbackFloors" must list { version: vX.Y.Z, what } with unique versions (empty when none)',
  );
  const extra = cfg?.release?.hostConfigNames;
  need(
    extra === undefined || (Array.isArray(extra) && extra.every((n) => typeof n === 'string' && CONFIG_VAR.test(n))),
    '"release.hostConfigNames" must be a list of upper-case variable names with an underscore',
  );
  for (const [id, rule] of Object.entries(legacy.grandfathered ?? {})) {
    need(
      /^\d+$/.test(id) && ['cells', 'level', 'state', 'tier'].includes(rule),
      `"legacy.grandfathered.${id}" must map a row id to cells / level / state / tier`,
    );
  }
  const freeze = cfg?.release?.freeze;
  if (freeze !== undefined) {
    const tasks = Array.isArray(freeze?.tasks) ? freeze.tasks : [];
    const named = (v) => typeof v === 'string' && v.trim() !== '';
    need(/^\d+\.\d+\.\d+$/.test(freeze?.version ?? ''), '"release.freeze.version" must look like X.Y.Z');
    need(
      /^\d{4}-\d{2}-\d{2}$/.test(freeze?.since ?? '') && !Number.isNaN(Date.parse(freeze.since)),
      '"release.freeze.since" must be a YYYY-MM-DD date',
    );
    need(
      tasks.length > 0 &&
        tasks.every((t) => named(t?.id) && named(t.what) && (t.mergedIn === null || (isCount(t.mergedIn) && t.mergedIn > 0))) &&
        new Set(tasks.map((t) => t.id)).size === tasks.length,
      '"release.freeze.tasks" must list tasks { id, what, mergedIn: null or the merged PR number } with unique ids',
    );
    need(
      Array.isArray(freeze?.legacy) && freeze.legacy.every((id) => isCount(id) && id > 0) && new Set(freeze.legacy).size === freeze.legacy.length,
      '"release.freeze.legacy" must be a list of distinct legacy row ids (empty when none)',
    );
  }
  return problems;
}

/**
 * While `release.freeze` is set, what may block that release is fixed (dev-loop §6): an open row
 * marked 「发版前必须关闭」 is a P1 or is listed in `freeze.legacy`; every listed id is in the table.
 */
export function lintFreeze(rows, freeze) {
  if (!freeze) return [];
  const listed = new Set(freeze.legacy);
  const problems = rows
    .filter((r) => isReleaseBlocker(r) && r.level !== 'P1' && !listed.has(r.id))
    .map(
      (r) =>
        `legacy ${r.id} (line ${r.line}): marked 「发版前必须关闭」 while ${LOOP_STATE} freezes the ${freeze.version} prerequisites — only a P1 or a row the coordinator lists in release.freeze.legacy blocks this release; otherwise drop the mark (dev-loop §6)`,
    );
  const ids = new Set(rows.map((r) => r.id));
  for (const id of freeze.legacy.filter((id) => !ids.has(id))) {
    problems.push(`${LOOP_STATE}: release.freeze.legacy lists ${id}, which is not a row of the legacy table`);
  }
  return problems;
}

/** The UTC day of a time, as `YYYY-MM-DD`. */
export const utcDay = (time) => new Date(time).toISOString().slice(0, 10);

/** Whether a commit subject, or a pull request's title, is one of the merge thread's records. */
export const isRecordSubject = (subject) => /^docs\(status\)!?:/.test(subject);

/**
 * How many record commits landed today and yesterday (UTC), as `[{ day, count }]`, today first.
 * `commits` is `[{ at, subject }]`. Records are written in batches (dev-loop §6); each batch is one
 * squashed commit. The patrol reports a day over `cadence.recordBatchesPerDayMax`, and
 * `pr-gate.mjs merge` refuses the record that would make it one.
 */
export function recordBatches(commits, now) {
  const days = commits.filter((c) => isRecordSubject(c.subject)).map((c) => utcDay(Date.parse(c.at)));
  return [now, now - 86_400_000].map(utcDay).map((day) => ({ day, count: days.filter((d) => d === day).length }));
}

/**
 * Host-version problems: it must be a release tag (when the checkout has tags) and not newer
 * than the checkout's own version. `tags` is the list of tags, or undefined when unknown.
 */
export function lintHostVersion(hostVersion, packageVersion, tags, requireTags) {
  const problems = [];
  if (compareVersions(hostVersion, packageVersion) > 0) {
    problems.push(`${LOOP_STATE}: host.version ${hostVersion} is newer than this checkout (${packageVersion})`);
  }
  // Without --require-tags a checkout that lacks tags (a shallow or partial clone) is not held to
  // this: CI fetches every tag and is where a host version that is no release fails.
  if (!requireTags) return problems;
  if (tags === undefined || tags.length === 0) {
    problems.push('no release tags in this checkout (--require-tags): git fetch origin --tags');
  } else if (!tags.includes(hostVersion)) {
    problems.push(`${LOOP_STATE}: host.version ${hostVersion} is not a release tag (if the checkout lacks tags: git fetch origin --tags)`);
  }
  return problems;
}

export function git(args) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

export const readRepoFile = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');
export const readLoopState = () => JSON.parse(readRepoFile(LOOP_STATE));

export function fileSize(rel) {
  try {
    return statSync(path.join(REPO_ROOT, rel)).size;
  } catch {
    return undefined;
  }
}

/** Release tags of the checkout (`vX.Y.Z`), or undefined when git gives none. */
export function releaseTags() {
  const out = git(['tag', '--list', 'v*']);
  return out === undefined ? undefined : out.split('\n').filter((t) => VERSION.test(t));
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--base');
  const base = at >= 0 ? args[at + 1] : undefined;
  if (at >= 0 && !base) {
    console.error('usage: loop-ledger.mjs [--base <git ref> [--allow-raise]] [--require-tags]');
    process.exit(2);
  }
  const allowRaise = args.includes('--allow-raise');

  let cfg;
  try {
    cfg = readLoopState();
  } catch (err) {
    console.error(`loop-ledger: ${LOOP_STATE}: ${err.message}`);
    process.exit(1);
  }
  const problems = lintConfig(cfg);
  if (problems.length === 0) {
    const rows = parseLegacyTable(readRepoFile(STATUS));
    problems.push(...lintLegacy(rows, cfg.legacy));
    problems.push(...lintFreeze(rows, cfg.release.freeze));
    problems.push(...lintBudgets(cfg.docBudgets, fileSize));
    const releaseMd = readRepoFile(RELEASE_MD);
    problems.push(...lintReleaseSections(releaseMd, cfg.release.hostStepTagFromSection));
    const known = hostConfigNames(
      readRepoFile('.env.example'),
      readRepoFile('docker-compose.yml'),
      readRepoFile('scripts/host-env-init.sh'),
      cfg.release.hostConfigNames ?? [],
    );
    problems.push(...lintConfigDeps(releaseMd, cfg.release.hostConfigDepFromSection, known));
    const packageVersion = JSON.parse(readRepoFile('package.json')).version;
    problems.push(
      ...lintHostVersion(cfg.host.version, packageVersion, releaseTags(), args.includes('--require-tags')),
    );
    if (base) {
      // Not on the base, or not readable there: no row can have changed tier against it.
      const baseStatus = git(['show', `${base}:${STATUS}`]);
      let baseRows;
      try {
        baseRows = baseStatus === undefined ? undefined : parseLegacyTable(baseStatus);
      } catch {
        baseRows = undefined;
      }
      if (baseRows) problems.push(...lintParkedDates(baseRows, rows));
      const baseText = git(['show', `${base}:${LOOP_STATE}`]);
      // Not on the base yet (the PR that adds the file): nothing to compare with.
      const raises = baseText === undefined ? [] : budgetRaises(JSON.parse(baseText).docBudgets, cfg.docBudgets);
      for (const r of raises) {
        const line = `${LOOP_STATE}: docBudgets["${r.file}"].ceiling goes up ${r.base} -> ${r.head ?? '(removed)'}`;
        if (allowRaise) console.log(`loop-ledger: ${line} (allowed: ratchet-raise label)`);
        else problems.push(`${line} — ceilings only go down; a reviewed raise carries the ratchet-raise label`);
      }
    }
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(`loop-ledger: ${p}`);
    process.exit(1);
  }
  console.log(`loop-ledger: OK${base ? ` against ${base}` : ''}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
