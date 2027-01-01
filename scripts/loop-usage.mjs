// scripts/loop-usage.mjs — what the development loop's sessions cost in tokens, for the patrol
// (scripts/loop-health.mjs --usage <file>, docs/runbooks/dev-loop.md §7). It reads a file and asks
// nobody: the patrol's session writes one line of JSON for each session of the project once a day,
//
//   { at, role, thread, session, since, model, effort, cache_read, cache_write, input, output, context_used }
//
// with the session's tokens since it began and the context it ended its last turn with, or
// `"usage": null` when they could not be read. Two snapshots of a session subtracted are what it used
// in between. Any other field is ignored, the estimated amount of money with it: amounts stay out of
// this repository and out of the report. Nothing here is a limit for a thread, and no gate asks it.
//
//   windows     snapshots taken within an hour are one batch. A window goes from one batch to another,
//               so what was merged in it and what was used in it are of the same days.
//   new session its first snapshot counts whole when it began after the first batch of the file; of
//               an older one nobody knows when it used that, so it is where its counting starts.
//   going back  a count that is lower than one before it is a snapshot out of order (the first file
//               has six): it is left out when a later one goes on from the higher count, and is
//               where counting starts again when none does. Never a negative number.
//   role        a thread is `other` before its pull request is open and after it is merged; what it
//               used up to the snapshot that says `author` is the author's, and after it too.
//
// A session that was over before its next snapshot is counted short. No dependencies.

const HOUR = 3_600_000;
const COUNTS = ['cache_read', 'cache_write', 'input', 'output'];
const isCount = (n) => Number.isFinite(n) && n >= 0;

/** The snapshots in the file's text, oldest first, and how many lines are not one: `{ rows, bad }`. */
export function parseSnapshots(text) {
  const rows = [];
  let bad = 0;
  for (const line of text.split('\n').filter((l) => l.trim() !== '')) {
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      raw = undefined;
    }
    const at = Date.parse(raw?.at);
    if (!Number.isFinite(at) || typeof raw.session !== 'string' || typeof raw.role !== 'string') {
      bad += 1;
      continue;
    }
    rows.push({
      at,
      role: raw.role,
      session: raw.session,
      since: Date.parse(raw.since),
      model: raw.model ?? undefined,
      effort: raw.effort ?? undefined,
      tokens: COUNTS.every((k) => isCount(raw[k])) ? COUNTS.reduce((sum, k) => sum + raw[k], 0) : undefined,
      context: isCount(raw.context_used) ? raw.context_used : undefined,
    });
  }
  return { rows: rows.sort((a, b) => a.at - b.at), bad };
}

/** The batches of snapshots, oldest first: `[{ from, to, rows }]`. */
export function batchesOf(rows) {
  const batches = [];
  for (const row of rows) {
    const last = batches.at(-1);
    if (last !== undefined && row.at - last.to <= HOUR) {
      last.rows.push(row);
      last.to = row.at;
    } else batches.push({ from: row.at, to: row.at, rows: [row] });
  }
  return batches;
}

/**
 * What was used from the first batch at or after `since` to the last one: `{ from, to, byRole, back,
 * uncounted }`, where `byRole` maps a role to its tokens, `back` is how many snapshots went back and
 * `uncounted` how many sessions of the last batch have no count to subtract from yet. Undefined
 * with less than two batches to subtract.
 */
export function usedSince(rows, since) {
  const batches = batchesOf(rows);
  const first = batches.find((b) => b.from >= since);
  const last = batches.at(-1);
  if (first === undefined || first === last) return undefined;
  const sessions = new Map();
  for (const row of rows) sessions.set(row.session, [...(sessions.get(row.session) ?? []), row]);
  const byRole = new Map();
  let back = 0;
  let uncounted = 0;
  for (const all of sessions.values()) {
    const read = all.filter((r) => r.tokens !== undefined);
    let before;
    let counted = false;
    for (const [i, row] of read.entries()) {
      const wentBack = before !== undefined && row.tokens < before.tokens;
      if (wentBack) {
        back += row.at > first.to ? 1 : 0;
        if (read.slice(i + 1).some((r) => r.tokens >= before.tokens)) continue;
      }
      const isNew = before === undefined && row.since > batches[0].from;
      if (row.at > first.to && !wentBack && (before !== undefined || isNew)) {
        const role = row.role === 'other' ? (before?.role ?? 'other') : row.role;
        byRole.set(role, (byRole.get(role) ?? 0) + row.tokens - (before?.tokens ?? 0));
        counted = true;
      }
      // `other` after `author` is the same author's thread.
      before = { tokens: row.tokens, role: row.role === 'other' ? (before?.role ?? 'other') : row.role };
    }
    if (!counted && all.at(-1).at >= last.from) uncounted += 1;
  }
  return { from: first.to, to: last.to, byRole, back, uncounted };
}

/**
 * The session that has each of `roles` now, from the last batch: the one that began last, as a
 * role's old session may still be listed. `{ role, session, context, overSince }`; `overSince` is the
 * first of the snapshots in a row, up to the last, that have more context than `line`.
 */
export function residents(rows, roles, line) {
  const latest = batchesOf(rows).at(-1)?.rows ?? [];
  return roles.flatMap((role) => {
    const now = latest.filter((r) => r.role === role).sort((a, b) => a.since - b.since).at(-1);
    if (now === undefined) return [];
    let overSince;
    for (const row of rows.filter((r) => r.session === now.session && r.context !== undefined)) {
      overSince = row.context > line ? (overSince ?? row.at) : undefined;
    }
    return [{ role, session: now.session, at: now.at, context: now.context, overSince }];
  });
}

/**
 * The sessions of the last batch that run on a model or an effort that `allocation` does not give
 * their role: `{ <role>: { <model>: [<effort>, ...] } }`, no effort listed means any. `seat` is for the
 * seats (`seat:<id>`) without a row of their own. A role without a row is not judged.
 */
export function misallocated(rows, allocation) {
  const latest = new Map((batchesOf(rows).at(-1)?.rows ?? []).map((r) => [r.session, r]));
  return [...latest.values()].filter((r) => {
    const allowed = allocation[r.role] ?? (r.role.startsWith('seat:') ? allocation.seat : undefined);
    if (allowed === undefined || r.model === undefined) return false;
    const efforts = allowed[r.model];
    return efforts === undefined || (efforts.length > 0 && r.effort !== undefined && !efforts.includes(r.effort));
  });
}

/** Tokens as the report writes them. */
export const tokens = (n) => (n >= 1e8 ? `${(n / 1e8).toFixed(1)} 亿` : n >= 1e4 ? `${Math.round(n / 1e4)} 万` : String(Math.round(n)));

/** The groups of roles the report gives shares for, in its order. */
const GROUPS = [
  ['作者', (r) => r === 'author'],
  ['评审', (r) => r.startsWith('seat:')],
  ['合并', (r) => r === 'merge'],
  ['协调与巡检', (r) => ['coordinator', 'patrol', 'maintenance'].includes(r)],
  ['其他', () => true],
];
/** The roles that are the loop looking at itself. */
const LOOP_ROLES = ['patrol', 'maintenance'];
/** A daily snapshot that is older than this was not taken. */
const STALE_HOURS = 36;

const sumOf = (byRole, pick) => [...byRole].reduce((sum, [role, n]) => sum + (pick(role) ? n : 0), 0);
const minute = (ms) => new Date(ms).toISOString().slice(5, 16).replace('T', ' ');

/**
 * The patrol's lines. `snapshots` is the file's text, null when it was asked for and could not be
 * read; `cfg` is `usage` of docs/state/loop.json; `days` the longest window. `count(window)` says
 * what GitHub knows of a window: `{ items, merges, verdicts }` (a Map of seat to number), each
 * undefined when it was not read.
 */
export function assessUsage({ snapshots, cfg, days, now, count }, add) {
  const none = (why) => add('usage', 'no-sample', '协调线程', `用量：${why}，token 花在哪、常驻会话过没过线这次没查`);
  if (cfg === undefined) return none('docs/state/loop.json 里没有 usage 一节');
  if (snapshots === null) return none('读不到快照文件');
  const { rows: all, bad } = parseSnapshots(snapshots);
  const rows = all.filter((r) => r.at <= now);
  const last = batchesOf(rows).at(-1);
  if (last === undefined) return none('快照文件里没有一份快照');
  if (now - last.to > STALE_HOURS * HOUR) return none(`最新一份快照是 ${minute(last.to)}（UTC），${Math.round((now - last.to) / HOUR)} 小时前的`);
  // A session has no count before its first turn ends; the patrol that takes the snapshot is always one.
  const isFirst = (r) => rows.find((o) => o.session === r.session) === r;
  const unread = last.rows.filter((r) => r.tokens === undefined && !isFirst(r)).length;
  const gaps = [
    ...(unread > 0 ? [`最新一份里 ${unread} 个会话读不到用量`] : []),
    ...(bad > 0 ? [`${bad} 行不是快照`] : []),
  ];
  if (gaps.length > 0) add('usage', 'no-sample', '协调线程', `用量：${gaps.join('，')}，下面各行没算它们`);

  // Where the tokens went.
  const used = usedSince(rows, now - days * 24 * HOUR);
  const total = used === undefined ? 0 : sumOf(used.byRole, () => true);
  if (used === undefined || total === 0) {
    add('usage-item', 'no-sample', '协调线程', `用量：近 ${days} 天的快照不到两份，减不出用量`);
  } else {
    const window = `${minute(used.from)} 到 ${minute(used.to)}（UTC）`;
    const left = new Set(used.byRole.keys());
    const shares = GROUPS.flatMap(([name, pick]) => {
      const own = [...left].filter(pick);
      own.forEach((r) => left.delete(r));
      return own.length > 0 ? [`${name} ${Math.round((100 * sumOf(used.byRole, (r) => own.includes(r))) / total)}%`] : [];
    });
    const short = [
      ...(used.uncounted > 0 ? [`${used.uncounted} 个会话还减不出来`] : []),
      ...(used.back > 0 ? [`${used.back} 份累计值倒退的没用`] : []),
    ];
    const notes = short.length > 0 ? `；${short.join('，')}` : '';
    const { items, merges, verdicts } = count(used);
    const each = items === undefined ? '合入的队列项没读到，没除' : items === 0 ? '没有合入的队列项' : `合入 ${items} 个队列项，每项 ${tokens(total / items)}`;
    add('usage-item', items === undefined ? 'no-sample' : 'ok', '协调线程', `用量：${window}共 ${tokens(total)} token，${each}；${shares.join('、')}${notes}`, '', items === undefined ? undefined : { samples: items, tokens: items > 0 ? Math.round(total / items) : undefined });

    const seats = [...used.byRole].filter(([role]) => role.startsWith('seat:'));
    const merging = used.byRole.get('merge');
    const perMerge = merges > 0 && merging !== undefined ? `；每次合入 ${tokens(merging / merges)}（${merges} 次）` : '';
    if (verdicts === undefined) {
      add('usage-verdict', 'no-sample', '协调线程', `用量：裁定没读到，每条裁定花多少没算${perMerge}`);
    } else {
      const given = [...verdicts.values()].reduce((a, b) => a + b, 0);
      const reviewing = seats.reduce((sum, [, n]) => sum + n, 0);
      const bySeat = seats
        .map(([role, n]) => [role.slice('seat:'.length), n, verdicts.get(role.slice('seat:'.length)) ?? 0])
        .map(([seat, n, v]) => `${seat} ${v > 0 ? `${tokens(n / v)}（${v} 条）` : `没有裁定，用了 ${tokens(n)}`}`);
      const perVerdict = given > 0 && reviewing > 0 ? `每条裁定 ${tokens(reviewing / given)} token（${given} 条）：${bySeat.join('、')}` : '没有可算的裁定';
      add('usage-verdict', 'ok', '协调线程', `用量：同一段时间${perVerdict}${perMerge}`, '', { samples: reviewing > 0 ? given : 0, tokens: given > 0 && reviewing > 0 ? Math.round(reviewing / given) : undefined });
    }

    const own = (100 * sumOf(used.byRole, (r) => LOOP_ROLES.includes(r))) / total;
    const isMuch = own > cfg.loopSharePercentMax;
    add('usage-loop-share', isMuch ? 'watch' : 'ok', '协调线程', `用量：巡检和每周维护自己用了全部的 ${own.toFixed(1)}%（线 ${cfg.loopSharePercentMax}%）`, isMuch ? '看是哪一次运行花的，少读的先少读' : '', { samples: 1, percent: Number(own.toFixed(1)), total });
  }

  // Residents over the rotation line. A new session may pass it within its first hours, so the line
  // asks for a rotation only when a day went by, which has task boundaries in it.
  const held = residents(rows, cfg.residentRoles, cfg.contextLine);
  const readable = held.filter((r) => r.context !== undefined);
  if (readable.length === 0) {
    add('usage-context', 'no-sample', '协调线程', '用量：最新一份快照里没有读得到上下文的常驻会话，过没过轮换线没查');
  } else {
    const over = readable.filter((r) => r.context > cfg.contextLine);
    const due = over.filter((r) => r.at - r.overSince >= cfg.overLineHours * HOUR);
    const name = (r) => `${r.role} ${tokens(r.context)}`;
    const fresh = over.filter((r) => !due.includes(r));
    add(
      'usage-context',
      due.length > 0 ? 'act' : 'ok',
      '协调线程',
      `常驻会话的上下文：${readable.length} 个里 ${over.length} 个超过轮换线 ${tokens(cfg.contextLine)}` +
        (due.length > 0 ? `，其中过线一天以上没换的 ${due.length} 个：${due.map(name).join('、')}` : '') +
        (fresh.length > 0 ? `；看到过线还不到一天的：${fresh.map(name).join('、')}` : ''),
      due.length > 0 ? '在它手上的任务做完时换新线程，交接页照已有规则写；换了这一条就消失（项目说明 §9）' : '',
      { samples: readable.length, 'over-line': over.length },
    );
  }

  const wrong = misallocated(rows, cfg.allocation);
  add(
    'usage-allocation',
    wrong.length > 0 ? 'act' : 'ok',
    '协调线程',
    wrong.length > 0
      ? `${wrong.length} 个会话的模型或 effort 和 docs/state/loop.json 的分配表不一样：${wrong.map((r) => `${r.role} ${r.session.slice(-5)}（${r.model}${r.effort === undefined ? '' : ` ${r.effort}`}）`).join('、')}`
      : '最新一份快照里，分配表写了的角色，模型和 effort 都对得上',
    wrong.length > 0 ? '换线程时改对，不在会话中途换；分配本身变了的改 usage.allocation' : '',
  );
}

/** Problems of `usage` of docs/state/loop.json, as printable lines without the file's name. */
export function lintUsage(usage) {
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
