// scripts/lib/rollback-goals-read.mjs — run inside the kernel image by scripts/lib/rollback-goals.sh
// (staging-rehearsal.sh's rollback drill): does the kernel now running read every goal stored here?
//
// stdin: for each workspace, a line with an owner's API key and a line with its stored plan
// revisions, `[{goal, revision, plan}]`. Each goal is read with get_goal, and every key of the
// stored plan has to be in the plan it answers: values may differ (a read masks credentials), a
// missing key is a part of the plan this kernel does not know. Prints one line of counts, field
// names and HTTP statuses, and exits 0 whatever it found — the caller reads the line.
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';

const KERNEL_HTTP = process.env.KERNEL_HTTP || 'http://kernel:8080';

/** The keys `stored` has and `read` does not, as paths without the places in lists. A read may put a
 *  text where a whole value is masked; no schema does. */
export function missingKeys(stored, read, at = '') {
  if (typeof read === 'string') return [];
  if (Array.isArray(stored)) {
    return stored.flatMap((item, i) =>
      missingKeys(item, Array.isArray(read) ? read[i] : undefined, `${at}[]`),
    );
  }
  if (stored === null || typeof stored !== 'object') return [];
  return Object.entries(stored).flatMap(([key, value]) => {
    const path = at ? `${at}.${key}` : key;
    return read !== null && typeof read === 'object' && Object.hasOwn(read, key)
      ? missingKeys(value, read[key], path)
      : [path];
  });
}

/** What the plans hold, by field name: what a green line was shown on. */
export function shapesOf(plans) {
  const keys = (items) => [...new Set(items.flatMap((item) => Object.keys(item ?? {})))].sort();
  const steps = plans.flatMap((plan) => plan.steps ?? []);
  const kinds = [...new Set(steps.map((step) => step.kind ?? 'worker'))].sort();
  const checks = plans.flatMap((plan) => plan.acceptance ?? []);
  const stepChecks = steps.flatMap((step) => step.acceptance ?? []);
  const stepCheckKinds = [...new Set(stepChecks.map((check) => check.kind))].sort();
  return `plan: ${keys(plans).join(' ')}; step: ${keys(steps).join(' ')}; step kinds: ${kinds.join(' ')}; check: ${keys(checks).join(' ')}; step check kinds: ${stepCheckKinds.join(' ') || 'none'}`;
}

/** `workspaces`: `[{key, plans}]`; `getGoal(key, goalRunId)` resolves to `{status, body}`. */
export async function readGoals(workspaces, getGoal) {
  const read = [];
  const problems = new Map();
  const count = (problem) => problems.set(problem, (problems.get(problem) ?? 0) + 1);
  let goals = 0;
  for (const { key, plans } of workspaces) {
    for (const goal of new Set(plans.map((row) => row.goal))) {
      goals += 1;
      const { status, body } = await getGoal(key, goal);
      const answered = body?.result?.planRevision;
      if (status !== 200 || !answered) {
        count(`HTTP ${status}`);
        continue;
      }
      const stored = plans.find((row) => row.goal === goal && row.revision === answered.revision);
      const missing = [...new Set(missingKeys(stored?.plan ?? { plan: null }, answered.plan))];
      if (missing.length > 0) count(`answered without ${missing.sort().join(', ')}`);
      else read.push(stored.plan);
    }
  }
  if (goals === 0) return 'unread goals — the database holds none, so nothing was shown';
  if (problems.size === 0) return `ok ${goals} goals (${shapesOf(read)})`;
  const why = [...problems].map(([problem, n]) => `${n}× ${problem}`).join('; ');
  return `unread goals — ${goals - read.length} of ${goals}: ${why}`;
}

async function getGoalOverHttp(key, goalRunId) {
  try {
    const res = await fetch(`${KERNEL_HTTP}/api/cap/get_goal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ goalRunId }),
    });
    return { status: res.status, body: await res.json().catch(() => undefined) };
  } catch {
    return { status: 'none', body: undefined };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lines = (await text(process.stdin)).split('\n').filter(Boolean);
  const workspaces = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    workspaces.push({ key: lines[i], plans: JSON.parse(lines[i + 1]) });
  }
  console.log(await readGoals(workspaces, getGoalOverHttp));
}
