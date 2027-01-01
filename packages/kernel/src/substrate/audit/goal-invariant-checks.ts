import { GOAL_PLANNER_NO_PROGRESS_LIMIT } from '@nexttime/shared';
import type { PoolClient } from 'pg';

/**
 * substrate/audit/goal-invariant-checks (S11 GO1; docs/goal-orchestration-and-admin-agent-plan-
 * 2026-10-16.md §3.3): the scheduled checks for the goal-execution invariants I-G1, I-G2, I-G5,
 * I-G6 and I-G9 — since GO19 (docs/procedure-steps-in-goals-design-2026-12-22.md §6) I-G10 to
 * I-G12 and I-G15, and since RS3 (docs/goal-refutation-design-2026-12-23.md §3.2) I-G17, I-G18 and I-G19 —
 * run by `invariant-checks.ts`'s `runInvariantChecks` with the rest and exported as
 * the same `nexttime_invariant_violations{invariant="I-G…"}` gauges. Same posture as that module
 * (read its doc comment): read-only, cross-workspace, plain SQL against the tables that hold the
 * facts (`goal_runs`, `plan_revisions`, `step_runs`, `goal_acceptance_checks`,
 * `step_approvals`, `goal_refutations` — application/goal;
 * `tasks`, `worker_runs` — application/task; `action_requests` — governance/approval;
 * `observations`, `decisions` — core), never an import of those modules — a monitor that trusted
 * the write path would miss exactly what it is here to catch.
 *
 * Each invariant is one gauge made of a few row-level conditions; a sampled row names the
 * condition it broke. Where the database already makes a breach unrepresentable (I-G1's unique
 * index, the goal tables' guard triggers for I-G2 and I-G5, I-G9's `withdrawn` guard) the check also
 * watches that the mechanism is still in place, as I4 / I12 do — a trigger counts only while it
 * fires in an ordinary session (`tgenabled` `'O'` or `'A'`; `'R'` fires only under
 * `session_replication_role = replica`).
 *
 * | # | Conditions counted |
 * |---|---|
 * | I-G1 one Task per attempt | `tasks_step_attempt_uidx` missing or not a valid unique index; a `worker` StepRun whose attempt Tasks do not number exactly 1..`attempt_count` (GO19: a step of another kind has none, design §5); a StepRun with more than one unfinished attempt Task at once (attempts are sequential, one layer of retry); an attempt Task with more than one WorkerRun (S11 GO2: the advancer's Tasks have no Task-internal retry, so a second run means a retry layer under the StepRun's) |
 * | I-G2 only current-plan steps advance | a guard trigger of `goal_runs` / `plan_revisions` / `step_runs` (goal/0001) or `tasks_goal_step_immutable` (task/0007) missing or not enabled; an unfinished StepRun (`pending` … `failed`, not superseded) whose definition is not in its GoalRun's current plan unchanged — dropped or redefined without being superseded; a finished one whose key the current plan redefines; a key of the current plan with no live StepRun while the GoalRun runs; an attempt Task started under a revision outside its StepRun's live window or under a revision never accepted; an accepted revision off the chain that `based_on_revision` walks back from the current one (newer than it, or skipped by it — I-G3); a revision on that chain that is not accepted |
 * | I-G5 an outcome rests on verification or the requester's word — the goal's, and a step's success on its own checks (GO4b) | `goal_runs_status_guard` (goal/0005), `goal_acceptance_checks_guard`, `step_runs_acceptance_guard` or `step_acceptance_checks_guard` (goal/0006), `goal_absence_baselines_guard`, `goal_acceptance_checks_seen_before` or `step_acceptance_checks_seen_before` (goal/0012), `goal_check_baselines_guard` or `goal_acceptance_checks_baseline` (goal/0029), `action_requests_reconciliation_seen_before` (governance/0029), `goal_review_assessments_guard` (goal/0019) or `tasks_review_guard` (task/0014) missing or not enabled; a GoalRun completed by check (`verified_by_check`) other than `achieved` (a CHECK keeps a person's Decision off it), or whose latest acceptance round has a check not `passed`, a check on a plan other than the current one, no check the platform made (an observation, or a Fact of the graph — GO4c), a review (GO18 F7) — or no round at all; a GoalRun completed on a review (`reviewer_assessed`, GO18) other than `achieved`, with a person's Decision, or whose latest round has a check not `passed`, one off the current plan, no review or a requester's confirmation — or no round at all; or (either basis) whose latest round has a check not as the plan in force declares it, or lacks one it declares (goal/0007, review #493 on GO4c); a GoalRun completed on the requester's word whose outcome Decision is not the requester's own, approved, naming the run and that outcome; a `passed` acceptance check with no evidence — an observation without an Observation of that check that satisfied its predicate, an absence check without one in which the gate confirmed the thing is not there or without an earlier baseline of its call that saw the thing (I-AB1, S11 「门确认不存在」 B-c), a fact check whose Fact is not the Link it names (GO4c), a confirmation without the requester's own Decision for that check, a review without its assessment passing it (GO18); in a run with `baselines_required`, a `passed` observation or fact check of the goal's whose latest baseline of that check by then, older than its evidence, is not as its plan says — did not hold for a change, held for a `hold` (I-BL1, I-BL2, RS2) — or that has none; a succeeded StepRun whose plan entry declares acceptance checks with no round of them, or whose latest round has a check not `passed` for its current attempt, lacks one it declares, or has one not as its plan entry declares it; a `passed` step acceptance check without its evidence, as for the goal's; the platform's `effect_seen` on a reconciled action resting on a "not there" answer without the request's own absence reconcile check under a confirmed version, or without an earlier baseline of its call that saw the thing before the action was raised (I-AB1, S11 「门确认不存在」 reconcile). A step's `observe_compare` check (OC-1) is among these: `passed` needs an Observation of that check, attempt and declared call whose value is to the check's reading what its relation says |
 * | I-G6 budget | a `running` GoalRun past its wall-clock budget by more than the grace period; or over its token, step or revision budget with no Task of it still running and nothing finished for the grace period — the advancer checks budgets between steps, so a Task that overshoots mid-run is not counted until it ends, and a run whose Worker steps all wait behind a person's decision or an action has nothing for its tokens to stop (GO19); or (S11 GO10) running with more autonomous planning rounds that ran a planner than `GOAL_PLANNER_NO_PROGRESS_LIMIT` since the later of its confirmation, its latest resume (`goal_run.resume`) and its latest step that succeeded — the breaker pauses it `no_progress` before another opens |
 * | I-G9 only live steps act | `action_requests_status_guard` (governance/0021, the `withdrawn` guard) or `action_requests_step_run_immutable` (governance/0022) missing or not enabled; a request of a cancelled StepRun, or of a cancelling / cancelled GoalRun, or of a superseded StepRun that the superseding revision did not release (`plan_revisions.removals`, goal/0004), still awaiting a decision or approved and queued (it is withdrawn in the transaction that cancels or revises); a request of a cancelled StepRun, or of a superseded one not released, that started executing after the step ended; a request created after its StepRun was superseded or cancelled; a request whose StepRun is not the one its Worker's Task runs for, or that records a StepRun with no Worker's Task behind it — unless that is an `operation` step, whose requests are the platform's (GO19) |
 * | I-G10 only a Worker's step has Tasks | `tasks_goal_step_kind` (task/0023) or `step_runs_kind` (goal/0028) missing or not enabled; a Task that names an `operation` or `approval` step; a StepRun whose `kind` is not what its plan entry says |
 * | I-G11 the platform acts only for a goal step its requester confirmed | `action_requests_platform_guard` (governance/0052) missing or not enabled; a platform ActionRequest without a step, for another than an `operation` step, made for another than the goal's requester, of a read-only goal, or not for the gate, Operation and definition its step's plan entry names (I-G13) |
 * | I-G12 one request per attempt of an operation step, and the step follows it | `step_runs_operation_guard` (goal/0031) missing or not enabled; `action_requests_step_attempt_uidx` missing or not a valid unique index; an attempt with more than one platform request; a platform request of an attempt its step never started; a started operation step whose recorded request is none, not one the platform made for it in that attempt or an earlier one, or an earlier one's where that attempt has its own; an operation step that succeeded though its request did not run |
 * | I-G15 a person decides a checkpoint, and only that moves it | `step_approvals_guard`, `step_runs_approval_guard` or `step_runs_withdraw_approval` (goal/0028) missing or not enabled; an approved or rejected StepApproval decided by another than a person of the workspace, by the requester when the plan does not let them or by another when it asks the requester, or without that person's own Decision of it that names the goal; an approval step that waits without a pending request of its attempt, or a pending request whose step does not wait on it; an approval step that succeeded without an approved request of its attempt, or failed without a rejected or expired one |
 * | I-G17 a refutation is of an achieved goal | a row of `goal_refutations` whose GoalRun is not `completed` as `achieved` — a refutation never changes the run, and a completed run never changes |
 * | I-G18 only the requester refutes, and takes it back | a refutation whose giver is not its GoalRun's requester or not a person of the workspace, or withdrawn by another than its giver |
 * | I-G19 refutations are only added | `goal_refutations_guard` (goal/0027) missing or not enabled; `goal_refutations_live_uidx` missing or not a valid unique index — what keeps one in force per goal, and what a reader's join to it relies on not to multiply rows; a GoalRun with more than one in force |
 *
 * A request a person released when a revision let its step finish ("让它跑完", §4.8) is listed on
 * that revision (`removals -> <stepKey> -> release`): it legitimately stays pending and may run
 * after its step was superseded (S11 GO3b), so I-G9 counts the superseded step's other requests
 * only.
 */

/** GO19: the kind of StepRun `s` — what its entry in the revision that introduced it says, `worker`
 *  when it says none. */
function stepKind(s: string): string {
  return `coalesce((
                   select e ->> 'kind' from plan_revisions intro
                    cross join lateral jsonb_array_elements(intro.plan -> 'steps') e
                    where intro.workspace_id = ${s}.workspace_id
                      and intro.goal_run_id = ${s}.goal_run_id
                      and intro.revision = ${s}.introduced_in_revision
                      and e ->> 'key' = ${s}.step_key
                    limit 1), 'worker')`;
}

/** A request `ar` of a superseded step `s` is one the superseding revision released (goal/0004). */
const RELEASED_BY_REVISION = `exists (
                   select 1 from plan_revisions pr
                    where pr.workspace_id = s.workspace_id and pr.goal_run_id = s.goal_run_id
                      and pr.revision = s.superseded_in_revision
                      and coalesce(pr.removals -> s.step_key -> 'release', '[]'::jsonb) ? ar.id::text)`;

interface ConditionRow {
  workspace_id: string;
  id: string;
  detail: string;
}

/** A row-level condition: its label (prefixed to each sampled row) and the query returning the
 *  rows that break it, newest or most relevant first. */
interface Condition {
  readonly label: string;
  readonly sql: string;
  readonly params?: readonly unknown[];
}

export interface GoalInvariantCheckResult {
  readonly invariant: string;
  readonly violations: number;
  readonly sample: readonly string[];
}

async function runConditions(
  client: PoolClient,
  invariant: string,
  conditions: readonly Condition[],
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  let violations = 0;
  const sample: string[] = [];
  for (const condition of conditions) {
    const result = await client.query<ConditionRow>(condition.sql, [...(condition.params ?? [])]);
    violations += result.rows.length;
    for (const row of result.rows) {
      if (sample.length >= sampleLimit) break;
      sample.push(`${condition.label} ${row.workspace_id}:${row.id} (${row.detail})`);
    }
  }
  return { invariant, violations, sample };
}

/** Each listed trigger that is missing or does not fire in an ordinary session: `tgenabled` must
 *  be `'O'` (origin) or `'A'` (always) — `'D'` is disabled, and `'R'` fires only under
 *  `session_replication_role = replica`, so `ENABLE REPLICA TRIGGER` switches a guard off too. */
function triggersEnabled(
  label: string,
  triggers: readonly (readonly [table: string, trigger: string])[],
): Condition {
  return {
    label,
    sql: `select e.tbl as workspace_id, e.trg as id, 'missing or not enabled' as detail
            from unnest($1::text[], $2::text[]) as e (tbl, trg)
           where not exists (
             select 1 from pg_trigger t
              where t.tgrelid = to_regclass(e.tbl) and t.tgname = e.trg
                and not t.tgisinternal and t.tgenabled in ('O', 'A')
           )
           order by e.tbl, e.trg`,
    params: [triggers.map(([table]) => table), triggers.map(([, trigger]) => trigger)],
  };
}

/** The unique index `index` of `table` missing, not unique or not valid. */
function uniqueIndexValid(table: string, index: string): Condition {
  return {
    label: 'index',
    sql: `select $1::text as workspace_id, $2::text as id,
                 'missing or not a valid unique index' as detail
          where not exists (
            select 1 from pg_index i
              join pg_class c on c.oid = i.indexrelid
             where c.relname = $2
               and i.indisunique and i.indisvalid
          )`,
    params: [table, index],
  };
}

// -------------------------------------------------------------------------------------------
// I-G1 — each attempt of a StepRun is at most one Task.
// -------------------------------------------------------------------------------------------

export async function checkIG1(
  client: PoolClient,
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  return runConditions(
    client,
    'I-G1',
    [
      uniqueIndexValid('tasks', 'tasks_step_attempt_uidx'),
      {
        label: 'attempts',
        sql: `select s.workspace_id, s.id,
                     'attempt_count ' || s.attempt_count || ', attempt tasks ' || count(t.id)
                       || ', highest ' || coalesce(max(t.step_attempt)::text, 'none') as detail
                from step_runs s
                left join tasks t
                  on t.workspace_id = s.workspace_id and t.step_run_id = s.id
                 and t.step_attempt is not null
               group by s.workspace_id, s.id, s.attempt_count, s.updated_at,
                        s.goal_run_id, s.introduced_in_revision, s.step_key
              having (count(t.id) <> s.attempt_count
                      or coalesce(max(t.step_attempt), 0) <> s.attempt_count)
                 and ${stepKind('s')} = 'worker'
               order by s.updated_at desc, s.id desc`,
      },
      {
        label: 'concurrent',
        sql: `select t.workspace_id, t.step_run_id as id,
                     count(*) || ' unfinished attempt tasks' as detail
                from tasks t
               where t.step_attempt is not null
                 and t.status in ('created', 'queued', 'running', 'waiting_approval')
               group by t.workspace_id, t.step_run_id
              having count(*) > 1
               order by t.workspace_id, t.step_run_id`,
      },
      {
        label: 'runs',
        sql: `select t.workspace_id, t.id,
                     count(wr.id) || ' worker runs for attempt ' || t.step_attempt as detail
                from tasks t
                join worker_runs wr on wr.workspace_id = t.workspace_id and wr.task_id = t.id
               where t.step_attempt is not null
               group by t.workspace_id, t.id, t.step_attempt
              having count(wr.id) > 1
               order by t.workspace_id, t.id`,
      },
    ],
    sampleLimit,
  );
}

// -------------------------------------------------------------------------------------------
// I-G2 — only steps of the current plan revision are advanced.
// -------------------------------------------------------------------------------------------

/** The plan entry of each StepRun in the revision that introduced it, and the GoalRun's current
 *  plan — the two the I-G2 conditions compare. "Unchanged" is jsonb equality of the whole entry,
 *  not containment: `@>` is partial for objects, so an entry redefined by adding a field would
 *  still contain the old one. */
const STEP_PLAN_ENTRIES = `
  with entries as (
    select s.workspace_id, s.id, s.goal_run_id, s.step_key, s.status, s.updated_at,
           g.status as goal_status, g.current_revision,
           (select e from jsonb_array_elements(intro.plan -> 'steps') e
             where e ->> 'key' = s.step_key limit 1) as intro_entry,
           cur.plan -> 'steps' as current_steps
      from step_runs s
      join goal_runs g on g.workspace_id = s.workspace_id and g.id = s.goal_run_id
      join plan_revisions intro
        on intro.workspace_id = s.workspace_id and intro.goal_run_id = s.goal_run_id
       and intro.revision = s.introduced_in_revision
      join plan_revisions cur
        on cur.workspace_id = g.workspace_id and cur.goal_run_id = g.id
       and cur.revision = g.current_revision
     where s.status <> 'superseded'
  )`;

/** The revisions in force, walked back from each GoalRun's current revision along
 *  `based_on_revision` (which is always smaller — a CHECK — so the walk ends). Every accepted
 *  revision is on it, and everything on it is accepted (I-G3: the accepted revisions are one chain). */
const REVISION_CHAIN = `
  with recursive chain as (
    select g.workspace_id, g.id as goal_run_id, g.current_revision as revision
      from goal_runs g
     where g.current_revision is not null
    union all
    select pr.workspace_id, pr.goal_run_id, pr.based_on_revision
      from chain c
      join plan_revisions pr
        on pr.workspace_id = c.workspace_id and pr.goal_run_id = c.goal_run_id
       and pr.revision = c.revision
     where pr.based_on_revision is not null
  )`;

export async function checkIG2(
  client: PoolClient,
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  return runConditions(
    client,
    'I-G2',
    [
      triggersEnabled('guards', [
        ['goal_runs', 'goal_runs_status_guard'],
        ['plan_revisions', 'plan_revisions_guard'],
        ['plan_revisions', 'plan_revisions_adopted'],
        ['step_runs', 'step_runs_status_guard'],
        ['tasks', 'tasks_goal_step_immutable'],
      ]),
      {
        label: 'unfinished-not-in-plan',
        sql: `${STEP_PLAN_ENTRIES}
              select workspace_id, id,
                     'step ' || step_key || ' is ' || status
                       || ' but revision ' || current_revision || ' does not hold it unchanged' as detail
                from entries
               where status in ('pending', 'ready', 'running', 'waiting', 'failed')
                 and not exists (select 1 from jsonb_array_elements(current_steps) e
                                  where e = intro_entry)
               order by updated_at desc, id desc`,
      },
      {
        label: 'finished-redefined',
        sql: `${STEP_PLAN_ENTRIES}
              select workspace_id, id,
                     'step ' || step_key || ' is ' || status
                       || ' but revision ' || current_revision || ' redefines its key' as detail
                from entries
               where status in ('succeeded', 'cancelled', 'skipped')
                 and exists (select 1 from jsonb_array_elements(current_steps) e
                              where e ->> 'key' = step_key)
                 and not exists (select 1 from jsonb_array_elements(current_steps) e
                                  where e = intro_entry)
               order by updated_at desc, id desc`,
      },
      {
        label: 'planned-without-step',
        sql: `select g.workspace_id, g.id,
                     'revision ' || g.current_revision || ' plans step ' || (e ->> 'key')
                       || ' with no live step run' as detail
                from goal_runs g
                join plan_revisions cur
                  on cur.workspace_id = g.workspace_id and cur.goal_run_id = g.id
                 and cur.revision = g.current_revision
                cross join lateral jsonb_array_elements(cur.plan -> 'steps') e
               where g.status in ('running', 'paused', 'verifying')
                 and not exists (
                   select 1 from step_runs s
                    where s.workspace_id = g.workspace_id and s.goal_run_id = g.id
                      and s.step_key = e ->> 'key' and s.status <> 'superseded'
                 )
               order by g.updated_at desc, g.id desc`,
      },
      {
        label: 'task-outside-window',
        sql: `select t.workspace_id, t.id,
                     'attempt ' || t.step_attempt || ' started under revision ' || t.plan_revision
                       || ', step live from ' || s.introduced_in_revision
                       || coalesce(' until ' || s.superseded_in_revision, '')
                       || ', revision ' || pr.status as detail
                from tasks t
                join step_runs s on s.workspace_id = t.workspace_id and s.id = t.step_run_id
                join plan_revisions pr
                  on pr.workspace_id = t.workspace_id and pr.goal_run_id = t.goal_run_id
                 and pr.revision = t.plan_revision
               where t.step_attempt is not null
                 and (pr.status <> 'accepted'
                      or t.plan_revision < s.introduced_in_revision
                      or (s.superseded_in_revision is not null
                          and t.plan_revision >= s.superseded_in_revision))
               order by t.created_at desc, t.id desc`,
      },
      {
        label: 'accepted-off-chain',
        sql: `${REVISION_CHAIN}
              select pr.workspace_id, pr.id,
                     'revision ' || pr.revision || ' accepted on '
                       || coalesce(pr.based_on_revision::text, 'none') || ', current is '
                       || coalesce(g.current_revision::text, 'none') || ', not on its chain' as detail
                from plan_revisions pr
                join goal_runs g on g.workspace_id = pr.workspace_id and g.id = pr.goal_run_id
               where pr.status = 'accepted'
                 and not exists (
                   select 1 from chain c
                    where c.workspace_id = pr.workspace_id and c.goal_run_id = pr.goal_run_id
                      and c.revision = pr.revision
                 )
               order by pr.decided_at desc, pr.id desc`,
      },
      {
        label: 'chain-not-accepted',
        sql: `${REVISION_CHAIN}
              select c.workspace_id, c.goal_run_id as id,
                     'revision ' || c.revision || ' is on the chain but '
                       || coalesce(pr.status, 'missing') as detail
                from chain c
                left join plan_revisions pr
                  on pr.workspace_id = c.workspace_id and pr.goal_run_id = c.goal_run_id
                 and pr.revision = c.revision
               where pr.status is distinct from 'accepted'
               order by c.workspace_id, c.goal_run_id, c.revision desc`,
      },
    ],
    sampleLimit,
  );
}

/** Whether the Fact a fact check (row `c`, goal/0007) rests on is the Link it names — its type and
 *  its two ends, each by id or by ObjectType and identity — as `goal_fact_is` decides it, in plain
 *  SQL. Only this part of a Fact's admissibility stays true after the check passed: a later
 *  confirmation, a supersession or an invalidation of the Fact may change the rest. */
function factIsNamed(c: string): string {
  const endpoint = (object: string, ref: string) => `(case
      when jsonb_typeof(${ref} -> 'objectId') = 'string'
        then ${object}.id::text = lower(${ref} ->> 'objectId')
      when jsonb_typeof(${ref} -> 'objectType') = 'string'
           and jsonb_typeof(${ref} -> 'identity') = 'object'
        then ${object}.object_type = ${ref} ->> 'objectType'
             and ${object}.identity_key = ${ref} -> 'identity'
      else false
    end)`;
  return `exists (
    select 1 from links l
      join objects src on src.workspace_id = l.workspace_id and src.id = l.source_object_id
      join objects tgt on tgt.workspace_id = l.workspace_id and tgt.id = l.target_object_id
     where l.workspace_id = ${c}.workspace_id and l.id = ${c}.fact_id
       and l.link_type = ${c}.fact_check ->> 'linkType'
       and ${endpoint('src', `${c}.fact_check -> 'source'`)}
       and ${endpoint('tgt', `${c}.fact_check -> 'target'`)})`;
}

/** Whether Observation `o` records what an absence check `c` (S11 「门确认不存在」 B,
 *  `observe_absent`) passes on, as goal/0011's guards and goal/0020's triggers require it: the
 *  gate's `absent` and no predicate, of the Gatekeeper and Operation `c` calls, under a version
 *  whose answers a person confirmed (`absentAnswersReview`: who and when, B-a) — a version of that
 *  Operation, published or since deprecated, that records the same confirmation (legacy 496). */
function absenceConfirmed(o: string, c: string): string {
  return `(${o}.content ? 'absent' and not (${o}.content ? 'expect')
          and ${o}.content ->> 'gatekeeperId' = ${c}.observation_check ->> 'gatekeeperId'
          and ${o}.content ->> 'operation' = ${c}.observation_check ->> 'operation'
          and jsonb_typeof(${o}.content #> '{absentAnswersReview,reviewedBy}') = 'string'
          and jsonb_typeof(${o}.content #> '{absentAnswersReview,reviewedAt}') = 'string'
          and ${o}.content #>> '{absentAnswersReview,reviewedBy}' <> ''
          and ${o}.content #>> '{absentAnswersReview,reviewedAt}' <> ''
          and exists (
            select 1 from objects op
             where op.workspace_id = ${c}.workspace_id and op.object_type = 'Operation'
               and op.identity_key ->> 'gatekeeperId' = ${c}.observation_check ->> 'gatekeeperId'
               and op.identity_key ->> 'name' = ${c}.observation_check ->> 'operation'
               and op.properties ->> 'status' in ('published', 'deprecated')
               and op.properties ->> 'absentAnswersReviewedBy'
                   = ${o}.content #>> '{absentAnswersReview,reviewedBy}'
               and op.properties ->> 'absentAnswersReviewedAt'
                   = ${o}.content #>> '{absentAnswersReview,reviewedAt}'))`;
}

/** I-AB1 (S11 「门确认不存在」 B-c, goal/0012): whether the run of absence check row `c` saw the thing
 *  it looks for before Observation `o` — a `seen_present` baseline of the check (`stepKey`: SQL for
 *  its step's key, `null` for the goal's own) with the same call, on an Observation of it older
 *  than `o` in which the gate answered with data. */
/** The step key of step acceptance check row `c` — what its baselines are named by. */
const STEP_KEY_OF_C =
  '(select s.step_key from step_runs s where s.workspace_id = c.workspace_id and s.id = c.step_run_id)';

function absenceSeenBefore(o: string, c: string, stepKey: string): string {
  return `exists (
    select 1 from goal_absence_baselines b
      join observations bo on bo.workspace_id = b.workspace_id and bo.id = b.observation_id
     where b.workspace_id = ${c}.workspace_id and b.goal_run_id = ${c}.goal_run_id
       and b.step_key is not distinct from ${stepKey} and b.check_key = ${c}.check_key
       and b.observation_check = ${c}.observation_check and b.status = 'seen_present'
       and bo.content ->> 'purpose' = 'absence_baseline' and not (bo.content ? 'absent')
       and bo.created_at < ${o}.created_at)`;
}

/** I-AB1 for a reconcile check (S11 「门确认不存在」 reconcile, governance/0029): whether the run of
 *  ActionRequest `a` saw what its reconcile check `c`'s absence call looks for before the request
 *  was raised — a `seen_present` baseline of the request's step or of the goal with the same call,
 *  on an Observation of it older than the request, in which the gate answered with data. */
function absenceSeenBeforeAction(a: string, c: string): string {
  return `exists (
    select 1 from step_runs s
      join goal_absence_baselines b
        on b.workspace_id = s.workspace_id and b.goal_run_id = s.goal_run_id
      join observations bo on bo.workspace_id = b.workspace_id and bo.id = b.observation_id
     where s.workspace_id = ${a}.workspace_id and s.id = ${a}.step_run_id
       and (b.step_key is null or b.step_key = s.step_key)
       and b.observation_check = ${c}.observation_check and b.status = 'seen_present'
       and bo.content ->> 'purpose' = 'absence_baseline' and not (bo.content ? 'absent')
       and bo.created_at < ${a}.requested_at)`;
}

/** Whether acceptance check row `c` is the declared check `d` (an element of a plan's
 *  `acceptance`), as the goal tables' guards bind them (goal/0006, goal/0007, goal/0011,
 *  goal/0019): the same key and kind, and the same check (an observation, an absence among them),
 *  Fact or — a goal's (`ofGoal`; a step has neither) — confirmation prompt or review declaration, or
 *  — only a step's — reading-compare declaration (goal/0030). */
function isDeclaredAs(c: string, d: string, ofGoal: boolean): string {
  return `(${d} ->> 'key' = ${c}.check_key and ${d} ->> 'kind' = ${c}.kind
          and case ${c}.kind
                when 'observe_predicate' then ${d} -> 'check' = ${c}.observation_check
                when 'observe_absent' then ${d} -> 'check' = ${c}.observation_check
                when 'fact_predicate' then ${d} -> 'fact' = ${c}.fact_check${
                  ofGoal
                    ? `\n                when 'review' then (${d} - 'kind' - 'key') = ${c}.review_check`
                    : `\n                when 'observe_compare' then (${d} - 'kind' - 'key') = ${c}.compare_check`
                }
                else ${ofGoal ? `${d} ->> 'prompt' = ${c}.prompt` : 'false'}
              end)`;
}

/** The checks GoalRun `g`'s verification round is made of on its current revision, as
 *  `goal_declared_acceptance` (goal/0007) and `plan.ts` `roundAcceptance` decide them: the plan's
 *  `acceptance`, or — without any — the requester's confirmation of the goal's statement under the
 *  implicit key. Null when the revision is missing. */
function goalDeclared(g: string): string {
  return `(select case when jsonb_typeof(p.plan -> 'acceptance') = 'array'
                            and jsonb_array_length(p.plan -> 'acceptance') > 0
                       then p.plan -> 'acceptance'
                       else jsonb_build_array(jsonb_build_object(
                              'kind', 'requester_confirm', 'key', 'requester_confirm',
                              'prompt', ${g}.statement))
                  end
             from plan_revisions p
            where p.workspace_id = ${g}.workspace_id and p.goal_run_id = ${g}.id
              and p.revision = ${g}.current_revision)`;
}

// -------------------------------------------------------------------------------------------
// I-G5 — a GoalRun's objective outcome rests on its verification or on its requester's word; a
// step with acceptance checks succeeds only on them (GO4b).
// -------------------------------------------------------------------------------------------

export async function checkIG5(
  client: PoolClient,
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  return runConditions(
    client,
    'I-G5',
    [
      triggersEnabled('guards', [
        ['goal_runs', 'goal_runs_status_guard'],
        ['goal_acceptance_checks', 'goal_acceptance_checks_guard'],
        ['step_runs', 'step_runs_acceptance_guard'],
        ['step_acceptance_checks', 'step_acceptance_checks_guard'],
        // S11 「门确认不存在」 B-c (goal/0012, I-AB1).
        ['goal_absence_baselines', 'goal_absence_baselines_guard'],
        ['goal_acceptance_checks', 'goal_acceptance_checks_seen_before'],
        ['step_acceptance_checks', 'step_acceptance_checks_seen_before'],
        // RS2 (goal/0029, I-BL1, I-BL2).
        ['goal_check_baselines', 'goal_check_baselines_guard'],
        ['goal_acceptance_checks', 'goal_acceptance_checks_baseline'],
        // S11 「门确认不存在」 reconcile (governance/0029, I-AB1).
        ['action_requests', 'action_requests_reconciliation_seen_before'],
        // S11 GO18 (goal/0019, task/0014): a review's verdict is its reviewer's scored report.
        ['goal_review_assessments', 'goal_review_assessments_guard'],
        ['tasks', 'tasks_review_guard'],
      ]),
      {
        label: 'achieved-by-check',
        sql: `with by_check as (
                select g.workspace_id, g.id, g.outcome, g.current_revision, g.ended_at,
                       (select max(c.round) from goal_acceptance_checks c
                         where c.workspace_id = g.workspace_id and c.goal_run_id = g.id) as round
                  from goal_runs g
                 where g.status = 'completed' and g.outcome_basis = 'verified_by_check'
              ),
              latest as (
                select b.workspace_id, b.id, b.outcome, b.round, b.ended_at,
                       count(c.check_key) filter (where c.status <> 'passed') as not_passed,
                       count(c.check_key)
                         filter (where c.plan_revision is distinct from b.current_revision) as off_plan,
                       count(c.check_key)
                         filter (where c.kind in ('observe_predicate', 'observe_absent',
                                                  'fact_predicate')) as made,
                       -- S11 GO18 (F7): a round with a review is never achieved by check alone.
                       count(c.check_key) filter (where c.kind = 'review') as reviewed
                  from by_check b
                  left join goal_acceptance_checks c
                    on c.workspace_id = b.workspace_id and c.goal_run_id = b.id and c.round = b.round
                 group by b.workspace_id, b.id, b.outcome, b.round, b.ended_at
              )
              select workspace_id, id,
                     concat_ws(', ',
                       case when outcome is distinct from 'achieved' then 'outcome ' || outcome end,
                       case when round is null then 'no acceptance round'
                            else 'round ' || round || ': ' || not_passed || ' not passed, '
                              || off_plan || ' off the current plan, ' || made
                              || ' made by the platform' end,
                       case when reviewed > 0 then reviewed || ' reviews' end) as detail
                from latest
               where outcome is distinct from 'achieved'
                  or round is null or not_passed > 0 or off_plan > 0 or made = 0 or reviewed > 0
               order by ended_at desc, id desc`,
      },
      // S11 GO18 (goal/0019, F7): achieved on a review — every check of the latest round passed on
      // the current plan, at least one a review, none the requester's confirmation (with one, the
      // outcome is on their word).
      {
        label: 'achieved-by-review',
        sql: `with by_review as (
                select g.workspace_id, g.id, g.outcome, g.current_revision, g.ended_at,
                       g.outcome_decision_id,
                       (select max(c.round) from goal_acceptance_checks c
                         where c.workspace_id = g.workspace_id and c.goal_run_id = g.id) as round
                  from goal_runs g
                 where g.status = 'completed' and g.outcome_basis = 'reviewer_assessed'
              ),
              latest as (
                select b.workspace_id, b.id, b.outcome, b.round, b.ended_at, b.outcome_decision_id,
                       count(c.check_key) filter (where c.status <> 'passed') as not_passed,
                       count(c.check_key)
                         filter (where c.plan_revision is distinct from b.current_revision) as off_plan,
                       count(c.check_key) filter (where c.kind = 'review') as reviewed,
                       count(c.check_key) filter (where c.kind = 'requester_confirm') as confirmed
                  from by_review b
                  left join goal_acceptance_checks c
                    on c.workspace_id = b.workspace_id and c.goal_run_id = b.id and c.round = b.round
                 group by b.workspace_id, b.id, b.outcome, b.round, b.ended_at, b.outcome_decision_id
              )
              select workspace_id, id,
                     concat_ws(', ',
                       case when outcome is distinct from 'achieved' then 'outcome ' || outcome end,
                       case when outcome_decision_id is not null then 'a person''s decision on it' end,
                       case when round is null then 'no acceptance round'
                            else 'round ' || round || ': ' || not_passed || ' not passed, '
                              || off_plan || ' off the current plan, ' || reviewed || ' reviews, '
                              || confirmed || ' confirmations' end) as detail
                from latest
               where outcome is distinct from 'achieved' or outcome_decision_id is not null
                  or round is null or not_passed > 0 or off_plan > 0 or reviewed = 0 or confirmed > 0
               order by ended_at desc, id desc`,
      },
      // goal/0007 (review #493 on GO4c): the round a run is achieved on is the one its plan in
      // force declares — no check other than as declared, none it declares missing.
      {
        label: 'achieved-not-as-declared',
        sql: `with by_check as (
                select g.workspace_id, g.id, g.ended_at,
                       (select max(c.round) from goal_acceptance_checks c
                         where c.workspace_id = g.workspace_id and c.goal_run_id = g.id) as round,
                       coalesce(${goalDeclared('g')}, '[]'::jsonb) as declared
                  from goal_runs g
                 where g.status = 'completed'
                   and g.outcome_basis in ('verified_by_check', 'reviewer_assessed')
              ),
              latest as (
                select b.workspace_id, b.id, b.ended_at, b.round,
                       (select count(*) from goal_acceptance_checks c
                         where c.workspace_id = b.workspace_id and c.goal_run_id = b.id
                           and c.round = b.round
                           and not exists (
                             select 1 from jsonb_array_elements(b.declared) d
                              where ${isDeclaredAs('c', 'd', true)})) as undeclared,
                       (select count(*) from jsonb_array_elements(b.declared) d
                         where not exists (
                           select 1 from goal_acceptance_checks c
                            where c.workspace_id = b.workspace_id and c.goal_run_id = b.id
                              and c.round = b.round and c.check_key = d ->> 'key')) as missing
                  from by_check b
                 where b.round is not null
              )
              select workspace_id, id,
                     'round ' || round || ': ' || undeclared
                       || ' not as the plan in force declares them, ' || missing
                       || ' declared checks missing' as detail
                from latest
               where undeclared > 0 or missing > 0
               order by ended_at desc, id desc`,
      },
      {
        label: 'requester-basis',
        sql: `select g.workspace_id, g.id,
                     g.outcome || ' on the requester''s word, decision '
                       || coalesce(g.outcome_decision_id::text, 'none') || ' is not theirs saying so' as detail
                from goal_runs g
               where g.status = 'completed' and g.outcome_basis = 'requester'
                 and not exists (
                   select 1 from decisions d
                    where d.workspace_id = g.workspace_id and d.id = g.outcome_decision_id
                      and d.decided_by = g.on_behalf_of and d.status = 'approved'
                      and d.rationale ->> 'decision' = 'goal_outcome'
                      and d.rationale ->> 'goalRunId' = g.id::text
                      and d.rationale ->> 'outcome' = g.outcome
                 )
               order by g.ended_at desc, g.id desc`,
      },
      // C-006 TR3b (goal/0023): a completed run with no outcome was reported — only a read-only
      // run a scheduled task started, with no acceptance check in any round and none its plan in
      // force declares, every step done (`goal_runs_status_guard` holds the same at the write).
      {
        label: 'reported',
        sql: `with reported as (
                select g.workspace_id, g.id, g.ended_at, g.trigger_run_id, g.read_only,
                       (select count(*) from goal_acceptance_checks c
                         where c.workspace_id = g.workspace_id and c.goal_run_id = g.id) as checks,
                       (select count(*) from plan_revisions p
                         where p.workspace_id = g.workspace_id and p.goal_run_id = g.id
                           and p.revision = g.current_revision and p.status = 'accepted'
                           and (coalesce(jsonb_typeof(p.plan -> 'acceptance'), 'null') = 'null'
                                or (jsonb_typeof(p.plan -> 'acceptance') = 'array'
                                    and jsonb_array_length(p.plan -> 'acceptance') = 0))) as undeclared,
                       (select count(*) from step_runs s
                         where s.workspace_id = g.workspace_id and s.goal_run_id = g.id
                           and s.status not in ('succeeded', 'skipped', 'superseded')) as not_done,
                       (select count(*) from step_runs s
                         where s.workspace_id = g.workspace_id and s.goal_run_id = g.id
                           and s.status in ('succeeded', 'skipped')) as done
                  from goal_runs g
                 where g.status = 'completed' and g.outcome is null
              )
              select workspace_id, id,
                     concat_ws(', ',
                       case when trigger_run_id is null then 'no scheduled task''s run' end,
                       case when not read_only then 'not read-only' end,
                       case when checks > 0 then checks || ' acceptance checks' end,
                       case when undeclared = 0 then 'its plan in force declares acceptance' end,
                       case when not_done > 0 or done = 0 then not_done || ' steps not done of '
                         || (not_done + done) end) as detail
                from reported
               where trigger_run_id is null or not read_only or checks > 0 or undeclared = 0
                  or not_done > 0 or done = 0
               order by ended_at desc, id desc`,
      },
      {
        label: 'passed-without-evidence',
        sql: `select c.workspace_id, c.goal_run_id as id,
                     'round ' || c.round || ' check ' || c.check_key || ' (' || c.kind
                       || ') passed without its evidence' as detail
                from goal_acceptance_checks c
                join goal_runs g on g.workspace_id = c.workspace_id and g.id = c.goal_run_id
               where c.status = 'passed'
                 and case c.kind
                       when 'observe_predicate' then not exists (
                         select 1 from observations o
                          where o.workspace_id = c.workspace_id and o.id = c.observation_id
                            and o.content ->> 'purpose' = 'acceptance_check'
                            and o.content ->> 'goalRunId' = c.goal_run_id::text
                            and o.content ->> 'round' = c.round::text
                            and o.content ->> 'checkKey' = c.check_key
                            and o.content ->> 'outcome' = 'satisfied'
                            and o.content ? 'expect' and not (o.content ? 'absent'))
                       -- S11 「门确认不存在」 B (goal/0011): the gate's confirmed absence, no predicate.
                       when 'observe_absent' then not exists (
                         select 1 from observations o
                          where o.workspace_id = c.workspace_id and o.id = c.observation_id
                            and o.content ->> 'purpose' = 'acceptance_check'
                            and o.content ->> 'goalRunId' = c.goal_run_id::text
                            and o.content ->> 'round' = c.round::text
                            and o.content ->> 'checkKey' = c.check_key
                            and o.content ->> 'outcome' = 'satisfied'
                            and ${absenceConfirmed('o', 'c')}
                            and ${absenceSeenBefore('o', 'c', 'null::text')})
                       when 'requester_confirm' then not exists (
                         select 1 from decisions d
                          where d.workspace_id = c.workspace_id and d.id = c.decision_id
                            and d.decided_by = g.on_behalf_of and d.status = 'approved'
                            and d.rationale ->> 'decision' = 'goal_outcome'
                            and d.rationale ->> 'outcome' = 'achieved'
                            and d.rationale ->> 'goalRunId' = c.goal_run_id::text
                            and d.rationale ->> 'round' = c.round::text
                            and d.rationale ->> 'checkKey' = c.check_key)
                       when 'fact_predicate' then not ${factIsNamed('c')}
                       -- S11 GO18 (goal/0019): its assessment, with that verdict.
                       when 'review' then not exists (
                         select 1 from goal_review_assessments a
                          where a.workspace_id = c.workspace_id and a.goal_run_id = c.goal_run_id
                            and a.round = c.round and a.check_key = c.check_key
                            and a.verdict = 'passed')
                       -- A kind this check does not know how to vouch for counts until it does.
                       else true
                     end
               order by c.settled_at desc, c.workspace_id, c.goal_run_id, c.round, c.check_key`,
      },
      {
        // RS2 (goal/0029, I-BL1, I-BL2): what the platform saw before the work is what the check
        // expected of it.
        label: 'passed-without-baseline',
        sql: `select c.workspace_id, c.goal_run_id as id,
                     'round ' || c.round || ' check ' || c.check_key || ' (' || c.kind
                       || ') passed, its baseline ' || coalesce(b.status, 'missing') as detail
                from goal_acceptance_checks c
                join goal_runs g on g.workspace_id = c.workspace_id and g.id = c.goal_run_id
                left join lateral (
                  select b.status, b.settled_at, b.observation_id
                    from goal_check_baselines b
                   where b.workspace_id = c.workspace_id and b.goal_run_id = c.goal_run_id
                     and b.check_key = c.check_key and b.kind = c.kind
                     and coalesce(b.observation_check, b.fact_check)
                         = coalesce(c.observation_check, c.fact_check)
                     and b.status <> 'pending' and b.status <> 'superseded'
                     and b.settled_at <= c.settled_at
                   order by b.take desc
                   limit 1) b on true
                left join observations seen
                  on seen.workspace_id = c.workspace_id and seen.id = b.observation_id
                left join observations evidence
                  on evidence.workspace_id = c.workspace_id and evidence.id = c.observation_id
               where g.baselines_required and c.status = 'passed'
                 and c.kind in ('observe_predicate', 'fact_predicate')
                 and (b.status is distinct from
                        case (select d ->> 'intent'
                                from plan_revisions p
                               cross join lateral jsonb_array_elements(p.plan -> 'acceptance') d
                               where p.workspace_id = c.workspace_id
                                 and p.goal_run_id = c.goal_run_id
                                 and p.revision = c.plan_revision and d ->> 'key' = c.check_key)
                          when 'hold' then 'satisfied' else 'unsatisfied' end
                      or not coalesce(
                           case c.kind
                             when 'observe_predicate' then seen.created_at < evidence.created_at
                             else b.settled_at < c.created_at
                           end, false))
               order by c.settled_at desc, c.workspace_id, c.goal_run_id, c.round, c.check_key`,
      },
      // S11 「门确认不存在」 reconcile (governance/0029, I-AB1): the platform's `effect_seen` on a
      // "not there" answer rests on the request's own absence reconcile check, under a confirmed
      // version, and on a baseline of its call that saw the thing before the action was raised.
      {
        label: 'reconciled-absent-unbaselined',
        sql: `select a.workspace_id, a.id,
                     'step run ' || a.step_run_id || ': the platform''s effect_seen on a "not there" answer without its own absence reconcile check under a confirmed version and an earlier baseline that saw the thing before the action' as detail
                from action_requests a
                join decisions d on d.workspace_id = a.workspace_id and d.id = a.reconciliation_decision_id
                join observations o
                  on o.workspace_id = a.workspace_id and o.id::text = d.rationale ->> 'observationId'
                left join action_request_reconcile_checks c
                  on c.workspace_id = a.workspace_id and c.action_request_id = a.id
               where d.decided_by is null and o.content ? 'absent'
                 and not coalesce(c.observation_check is not null
                                  and not (c.observation_check ? 'expect')
                                  and ${absenceConfirmed('o', 'c')}
                                  and ${absenceSeenBeforeAction('a', 'c')}, false)
               order by a.requested_at desc, a.id desc`,
      },
      // S11 GO4b: a step whose plan entry (in the revision that introduced it) declares acceptance
      // checks succeeds only on them — never on its Worker's word.
      {
        label: 'step-succeeded-unverified',
        sql: `with declared as (
                select s.workspace_id, s.id, s.step_key, s.attempt_count, s.updated_at,
                       e -> 'acceptance' as acceptance,
                       (select max(c.round) from step_acceptance_checks c
                         where c.workspace_id = s.workspace_id and c.step_run_id = s.id) as round
                  from step_runs s
                  join plan_revisions intro
                    on intro.workspace_id = s.workspace_id and intro.goal_run_id = s.goal_run_id
                   and intro.revision = s.introduced_in_revision
                 cross join lateral jsonb_array_elements(intro.plan -> 'steps') e
                 where s.status = 'succeeded' and e ->> 'key' = s.step_key
                   and jsonb_typeof(e -> 'acceptance') = 'array'
                   and jsonb_array_length(e -> 'acceptance') > 0
              ),
              latest as (
                select d.workspace_id, d.id, d.step_key, d.attempt_count, d.updated_at, d.round,
                       (select count(*) from step_acceptance_checks c
                         where c.workspace_id = d.workspace_id and c.step_run_id = d.id
                           and c.round = d.round
                           and (c.status <> 'passed' or c.step_attempt <> d.attempt_count))
                         as not_passed,
                       (select count(*) from jsonb_array_elements(d.acceptance) a
                         where not exists (
                           select 1 from step_acceptance_checks c
                            where c.workspace_id = d.workspace_id and c.step_run_id = d.id
                              and c.round = d.round and c.check_key = a ->> 'key')) as missing
                  from declared d
              )
              select workspace_id, id,
                     'step ' || step_key || ' succeeded at attempt ' || attempt_count || ': '
                       || case when round is null then 'no acceptance round'
                               else 'round ' || round || ': ' || not_passed
                                 || ' not passed for that attempt, ' || missing
                                 || ' declared checks missing' end as detail
                from latest
               where round is null or not_passed > 0 or missing > 0
               order by updated_at desc, id desc`,
      },
      {
        label: 'step-succeeded-not-as-declared',
        sql: `with declared as (
                select s.workspace_id, s.id, s.step_key, s.updated_at,
                       e -> 'acceptance' as acceptance,
                       (select max(c.round) from step_acceptance_checks c
                         where c.workspace_id = s.workspace_id and c.step_run_id = s.id) as round
                  from step_runs s
                  join plan_revisions intro
                    on intro.workspace_id = s.workspace_id and intro.goal_run_id = s.goal_run_id
                   and intro.revision = s.introduced_in_revision
                 cross join lateral jsonb_array_elements(intro.plan -> 'steps') e
                 where s.status = 'succeeded' and e ->> 'key' = s.step_key
                   and jsonb_typeof(e -> 'acceptance') = 'array'
                   and jsonb_array_length(e -> 'acceptance') > 0
              ),
              latest as (
                select d.workspace_id, d.id, d.step_key, d.updated_at, d.round,
                       (select count(*) from step_acceptance_checks c
                         where c.workspace_id = d.workspace_id and c.step_run_id = d.id
                           and c.round = d.round
                           and not exists (
                             select 1 from jsonb_array_elements(d.acceptance) a
                              where ${isDeclaredAs('c', 'a', false)})) as undeclared
                  from declared d
                 where d.round is not null
              )
              select workspace_id, id,
                     'step ' || step_key || ' round ' || round || ': ' || undeclared
                       || ' not as its plan entry declares them' as detail
                from latest
               where undeclared > 0
               order by updated_at desc, id desc`,
      },
      {
        label: 'step-passed-without-evidence',
        sql: `select c.workspace_id, c.step_run_id as id,
                     'round ' || c.round || ' check ' || c.check_key || ' (' || c.kind
                       || ') passed without its evidence' as detail
                from step_acceptance_checks c
               where c.status = 'passed'
                 and case c.kind
                       when 'observe_predicate' then not exists (
                         select 1 from observations o
                          where o.workspace_id = c.workspace_id and o.id = c.observation_id
                            and o.content ->> 'purpose' = 'step_acceptance_check'
                            and o.content ->> 'goalRunId' = c.goal_run_id::text
                            and o.content ->> 'stepRunId' = c.step_run_id::text
                            and o.content ->> 'round' = c.round::text
                            and o.content ->> 'checkKey' = c.check_key
                            and o.content ->> 'outcome' = 'satisfied'
                            and o.content ? 'expect' and not (o.content ? 'absent'))
                       when 'observe_absent' then not exists (
                         select 1 from observations o
                          where o.workspace_id = c.workspace_id and o.id = c.observation_id
                            and o.content ->> 'purpose' = 'step_acceptance_check'
                            and o.content ->> 'goalRunId' = c.goal_run_id::text
                            and o.content ->> 'stepRunId' = c.step_run_id::text
                            and o.content ->> 'round' = c.round::text
                            and o.content ->> 'checkKey' = c.check_key
                            and o.content ->> 'outcome' = 'satisfied'
                            and ${absenceConfirmed('o', 'c')}
                            and ${absenceSeenBefore('o', 'c', STEP_KEY_OF_C)})
                       when 'fact_predicate' then not ${factIsNamed('c')}
                       when 'observe_compare' then not exists (
                         select 1 from observations o
                          where o.workspace_id = c.workspace_id and o.id = c.observation_id
                            and o.content ->> 'purpose' = 'step_acceptance_check'
                            and o.content ->> 'goalRunId' = c.goal_run_id::text
                            and o.content ->> 'stepRunId' = c.step_run_id::text
                            and o.content ->> 'stepAttempt' = c.step_attempt::text
                            and o.content ->> 'round' = c.round::text
                            and o.content ->> 'checkKey' = c.check_key
                            and o.content ->> 'gatekeeperId' = c.compare_check #>> '{observe,gatekeeperId}'
                            and o.content ->> 'operation' = c.compare_check #>> '{observe,operation}'
                            and o.content ->> 'path' = c.compare_check #>> '{observe,path}'
                            and not (o.content ?| array['expect', 'absent', 'reading'])
                            and goal_compared_agree(
                                  c.compare_check ->> 'relation', c.reading, o.content -> 'value'))
                       -- A kind this check does not know how to vouch for counts until it does.
                       else true
                     end
               order by c.settled_at desc, c.workspace_id, c.step_run_id, c.round, c.check_key`,
      },
    ],
    sampleLimit,
  );
}

// -------------------------------------------------------------------------------------------
// I-G6 — a GoalRun stays within its budget; past it, it pauses.
// -------------------------------------------------------------------------------------------

export const DEFAULT_GOAL_BUDGET_GRACE_MS = 10 * 60 * 1000;

export async function checkIG6(
  client: PoolClient,
  sampleLimit: number,
  graceMs: number,
): Promise<GoalInvariantCheckResult> {
  const cutoff = new Date(Date.now() - graceMs).toISOString();
  return runConditions(
    client,
    'I-G6',
    [
      {
        label: 'wall-clock',
        sql: `select g.workspace_id, g.id,
                     'running since ' || g.confirmed_at || ', budget '
                       || g.budget_max_wall_clock_seconds || ' s' as detail
                from goal_runs g
               where g.status = 'running'
                 and g.confirmed_at + make_interval(secs => g.budget_max_wall_clock_seconds)
                     < $1::timestamptz
               order by g.confirmed_at, g.id`,
        params: [cutoff],
      },
      {
        label: 'usage',
        sql: `with usage as (
                select g.workspace_id, g.id, g.updated_at, g.budget_max_tokens,
                       g.budget_max_steps, g.budget_max_revisions,
                       -- What the run's calls counted, as the budget is judged (legacy 967 stage 2).
                       coalesce(sum(t.tokens_counted), 0) as tokens,
                       -- Every attempt of every step, whatever its kind (GO19).
                       (select coalesce(sum(s.attempt_count), 0) from step_runs s
                         where s.workspace_id = g.workspace_id and s.goal_run_id = g.id) as steps,
                       exists (select 1 from step_runs s
                                where s.workspace_id = g.workspace_id and s.goal_run_id = g.id
                                  and s.kind = 'worker'
                                  and s.status in ('ready', 'running', 'waiting', 'failed')
                       ) as tokens_stop_a_step,
                       count(t.id) filter (
                         where t.status in ('created', 'queued', 'running', 'waiting_approval')
                       ) as unfinished,
                       max(coalesce(t.completed_at, t.failed_at, t.cancelled_at)) as last_task_end,
                       (select count(*) - 1 from plan_revisions pr
                         where pr.workspace_id = g.workspace_id and pr.goal_run_id = g.id
                           and pr.status = 'accepted') as revisions
                  from goal_runs g
                  left join tasks t on t.workspace_id = g.workspace_id and t.goal_run_id = g.id
                 where g.status = 'running'
                 group by g.workspace_id, g.id
              )
              select workspace_id, id,
                     'tokens ' || tokens || '/' || budget_max_tokens
                       || ', steps ' || steps || '/' || budget_max_steps
                       || ', revisions ' || revisions || '/' || budget_max_revisions as detail
                from usage
               where ((tokens > budget_max_tokens and tokens_stop_a_step)
                      or steps > budget_max_steps
                      or revisions > budget_max_revisions)
                 and unfinished = 0
                 and greatest(updated_at, coalesce(last_task_end, updated_at)) < $1::timestamptz
               order by updated_at, id`,
        params: [cutoff],
      },
      {
        label: 'no-progress',
        sql: `with marks as (
                select g.workspace_id, g.id,
                       greatest(
                         g.confirmed_at,
                         (select max(a.created_at) from audit_records a
                           where a.workspace_id = g.workspace_id and a.resource_id = g.id
                             and a.action = 'goal_run.resume'),
                         (select max(s.ended_at) from step_runs s
                           where s.workspace_id = g.workspace_id and s.goal_run_id = g.id
                             and s.status = 'succeeded')
                       ) as since
                  from goal_runs g
                 where g.status = 'running'
              )
              select m.workspace_id, m.id,
                     count(r.id) || ' autonomous planning rounds since ' || m.since
                       || ' with no step succeeding and no person acting' as detail
                from marks m
                join goal_planning_rounds r
                  on r.workspace_id = m.workspace_id and r.goal_run_id = m.id
                 and r.kind = 'autonomous' and r.created_at >= m.since
                 and exists (select 1 from tasks t
                              where t.workspace_id = r.workspace_id and t.planning_round_id = r.id)
               group by m.workspace_id, m.id, m.since
              having count(r.id) > $1
               order by m.since, m.id`,
        params: [GOAL_PLANNER_NO_PROGRESS_LIMIT],
      },
    ],
    sampleLimit,
  );
}

// -------------------------------------------------------------------------------------------
// I-G9 — only a live step of a live GoalRun raises actions, and only those run.
// -------------------------------------------------------------------------------------------

export async function checkIG9(
  client: PoolClient,
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  return runConditions(
    client,
    'I-G9',
    [
      triggersEnabled('guard', [
        ['action_requests', 'action_requests_status_guard'],
        ['action_requests', 'action_requests_step_run_immutable'],
      ]),
      {
        label: 'not-withdrawn',
        sql: `select ar.workspace_id, ar.id,
                     ar.status || ' while step ' || s.status || ', goal ' || g.status as detail
                from action_requests ar
                join step_runs s on s.workspace_id = ar.workspace_id and s.id = ar.step_run_id
                join goal_runs g on g.workspace_id = s.workspace_id and g.id = s.goal_run_id
               where ar.status in ('pending_approval', 'approved', 'auto_approved')
                 and (s.status = 'cancelled' or g.status in ('cancelling', 'cancelled')
                      or (s.status = 'superseded' and not ${RELEASED_BY_REVISION}))
               order by ar.requested_at desc, ar.id desc`,
      },
      {
        label: 'ran-after-cancel',
        sql: `select ar.workspace_id, ar.id,
                     'executing at ' || ar.executing_at || ', step ' || s.status || ' at ' || s.ended_at as detail
                from action_requests ar
                join step_runs s on s.workspace_id = ar.workspace_id and s.id = ar.step_run_id
               where (s.status = 'cancelled'
                      or (s.status = 'superseded' and not ${RELEASED_BY_REVISION}))
                 and ar.executing_at > s.ended_at
               order by ar.executing_at desc, ar.id desc`,
      },
      {
        label: 'raised-after-end',
        sql: `select ar.workspace_id, ar.id,
                     'requested at ' || ar.requested_at || ', step ' || s.status
                       || ' at ' || s.ended_at as detail
                from action_requests ar
                join step_runs s on s.workspace_id = ar.workspace_id and s.id = ar.step_run_id
               where s.status in ('superseded', 'cancelled')
                 and ar.requested_at > s.ended_at
               order by ar.requested_at desc, ar.id desc`,
      },
      // One condition, two queries, so neither joins the three tables whole: a request that
      // records a step its Worker's Task does not run for (from `action_requests_step_run_idx`),
      // and a request that records none although its Worker's Task runs for a step (from
      // `tasks_goal_run_idx` through `worker_runs_task_idx` and
      // `action_requests_parent_worker_run_idx`).
      {
        label: 'step-mismatch',
        sql: `select ar.workspace_id, ar.id,
                     'request step ' || ar.step_run_id
                       || ', task step ' || coalesce(t.step_run_id::text, 'none') as detail
                from action_requests ar
                left join worker_runs wr
                  on wr.workspace_id = ar.workspace_id and wr.id = ar.parent_worker_run_id
                left join tasks t on t.workspace_id = wr.workspace_id and t.id = wr.task_id
               where ar.step_run_id is not null
                 and t.step_run_id is distinct from ar.step_run_id
                 and not (ar.parent_worker_run_id is null and exists (
                   select 1 from step_runs s
                    where s.workspace_id = ar.workspace_id and s.id = ar.step_run_id
                      and ${stepKind('s')} = 'operation'))
               order by ar.requested_at desc, ar.id desc`,
      },
      {
        label: 'step-mismatch',
        sql: `select ar.workspace_id, ar.id,
                     'request step none, task step ' || t.step_run_id as detail
                from tasks t
                join worker_runs wr on wr.workspace_id = t.workspace_id and wr.task_id = t.id
                join action_requests ar
                  on ar.workspace_id = wr.workspace_id and ar.parent_worker_run_id = wr.id
               where t.goal_run_id is not null
                 and ar.step_run_id is null
               order by ar.requested_at desc, ar.id desc`,
      },
    ],
    sampleLimit,
  );
}

// -------------------------------------------------------------------------------------------
// I-G10, I-G11, I-G12, I-G15 — GO19: a step that is an action, or asks a person.
// -------------------------------------------------------------------------------------------

export async function checkIG10(
  client: PoolClient,
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  return runConditions(
    client,
    'I-G10',
    [
      triggersEnabled('guards', [
        ['tasks', 'tasks_goal_step_kind'],
        ['step_runs', 'step_runs_kind'],
      ]),
      {
        label: 'task-of-another-kind',
        sql: `select t.workspace_id, t.id,
                     'task of step ' || s.step_key || ', kind ' || s.kind as detail
                from step_runs s
                join tasks t on t.workspace_id = s.workspace_id and t.step_run_id = s.id
               where s.kind <> 'worker'
               order by t.created_at desc, t.id desc`,
      },
      {
        label: 'kind-not-as-planned',
        sql: `select s.workspace_id, s.id,
                     'step ' || s.step_key || ' is ' || s.kind || ', its plan entry says '
                       || ${stepKind('s')} as detail
                from step_runs s
               where s.kind <> ${stepKind('s')}
               order by s.updated_at desc, s.id desc`,
      },
    ],
    sampleLimit,
  );
}

export async function checkIG11(
  client: PoolClient,
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  return runConditions(
    client,
    'I-G11',
    [
      triggersEnabled('guard', [['action_requests', 'action_requests_platform_guard']]),
      {
        label: 'not-of-its-step',
        sql: `select ar.workspace_id, ar.id,
                     'for ' || ar.on_behalf_of || ' in step '
                       || coalesce(s.step_key || ', kind ' || s.kind, 'none') || ', requester '
                       || coalesce(g.on_behalf_of::text, 'none')
                       || case when g.read_only then ', read-only goal' else '' end as detail
                from action_requests ar
                left join step_runs s
                  on s.workspace_id = ar.workspace_id and s.id = ar.step_run_id
                left join goal_runs g
                  on g.workspace_id = s.workspace_id and g.id = s.goal_run_id
               where ar.actor_runtime = 'platform'
                 and (s.kind is distinct from 'operation'
                      or g.on_behalf_of is distinct from ar.on_behalf_of
                      or g.read_only)
               order by ar.requested_at desc, ar.id desc`,
      },
      {
        label: 'not-as-confirmed',
        sql: `select ar.workspace_id, ar.id,
                     ar.action_kind || ' of gate ' || ar.gatekeeper_id || ', definition '
                       || coalesce(ar.operation_digest, 'none') || ', step ' || s.step_key
                       || ' names ' || coalesce((e.entry -> 'operation')::text, 'none') as detail
                from action_requests ar
                join step_runs s on s.workspace_id = ar.workspace_id and s.id = ar.step_run_id
                left join lateral (
                  select step as entry
                    from plan_revisions pr
                   cross join lateral jsonb_array_elements(pr.plan -> 'steps') as step
                   where pr.workspace_id = s.workspace_id and pr.goal_run_id = s.goal_run_id
                     and pr.revision = s.introduced_in_revision and step ->> 'key' = s.step_key
                   limit 1) e on true
               where ar.actor_runtime = 'platform' and s.kind = 'operation'
                 and (ar.gatekeeper_id::text
                        is distinct from lower(e.entry #>> '{operation,gatekeeperId}')
                      or ar.action_kind is distinct from e.entry #>> '{operation,name}'
                      or ar.operation_digest is distinct from e.entry #>> '{operation,digest}')
               order by ar.requested_at desc, ar.id desc`,
      },
    ],
    sampleLimit,
  );
}

export async function checkIG12(
  client: PoolClient,
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  return runConditions(
    client,
    'I-G12',
    [
      triggersEnabled('guard', [['step_runs', 'step_runs_operation_guard']]),
      uniqueIndexValid('action_requests', 'action_requests_step_attempt_uidx'),
      {
        label: 'several-of-an-attempt',
        sql: `select ar.workspace_id, ar.step_run_id as id,
                     count(*) || ' requests of attempt ' || ar.step_attempt as detail
                from action_requests ar
               where ar.actor_runtime = 'platform'
               group by ar.workspace_id, ar.step_run_id, ar.step_attempt
              having count(*) > 1
               order by max(ar.requested_at) desc, ar.step_run_id`,
      },
      {
        label: 'attempt-not-started',
        sql: `select ar.workspace_id, ar.id,
                     'made for attempt ' || coalesce(ar.step_attempt::text, 'none') || ', step '
                       || s.step_key || ' has started ' || s.attempt_count as detail
                from action_requests ar
                join step_runs s on s.workspace_id = ar.workspace_id and s.id = ar.step_run_id
               where ar.actor_runtime = 'platform'
                 and coalesce(ar.step_attempt > s.attempt_count, true)
               order by ar.requested_at desc, ar.id desc`,
      },
      {
        label: 'request-not-its-own',
        sql: `select s.workspace_id, s.id,
                     'step ' || s.step_key || ', attempt ' || s.attempt_count || ', request '
                       || coalesce(s.action_request_id::text, 'none') as detail
                from step_runs s
               where s.kind = 'operation' and s.attempt_count > 0
                 and not exists (
                   select 1 from action_requests ar
                    where ar.workspace_id = s.workspace_id and ar.id = s.action_request_id
                      and ar.step_run_id = s.id and ar.actor_runtime = 'platform'
                      and ar.step_attempt <= s.attempt_count
                      -- An attempt given an earlier one's request back has none of its own (I-G4).
                      and not exists (
                        select 1 from action_requests own
                         where own.workspace_id = s.workspace_id and own.step_run_id = s.id
                           and own.actor_runtime = 'platform'
                           and own.step_attempt = s.attempt_count and own.id <> ar.id))
               order by s.updated_at desc, s.id desc`,
      },
      {
        label: 'succeeded-without-running',
        sql: `select s.workspace_id, s.id,
                     'step ' || s.step_key || ', request ' || coalesce(ar.status, 'none') as detail
                from step_runs s
                left join action_requests ar
                  on ar.workspace_id = s.workspace_id and ar.id = s.action_request_id
               where s.kind = 'operation' and s.status = 'succeeded'
                 and not coalesce(
                       ar.status in ('executed', 'verified')
                       -- Once seen to have run it may be compensated after the step succeeded.
                       or (ar.status in ('failed', 'compensated')
                           and ar.failure_kind = 'outcome_unknown'
                           and ar.reconciliation = 'effect_seen'), false)
               order by s.updated_at desc, s.id desc`,
      },
    ],
    sampleLimit,
  );
}

export async function checkIG15(
  client: PoolClient,
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  return runConditions(
    client,
    'I-G15',
    [
      triggersEnabled('guards', [
        ['step_approvals', 'step_approvals_guard'],
        ['step_runs', 'step_runs_approval_guard'],
        ['step_runs', 'step_runs_withdraw_approval'],
      ]),
      {
        label: 'decided-by-another',
        sql: `select a.workspace_id, a.id,
                     a.status || ' by ' || a.decided_by || ' (' || p.kind || '), asked of '
                       || a.approver_kind || ', requester ' || a.requester_id as detail
                from step_approvals a
                join principals p on p.workspace_id = a.workspace_id and p.id = a.decided_by
               where a.status in ('approved', 'rejected')
                 and (p.kind <> 'human'
                      or (a.approver_kind = 'requester' and a.decided_by <> a.requester_id)
                      or (not a.requester_may_decide and a.decided_by = a.requester_id))
               order by a.settled_at desc, a.id desc`,
      },
      {
        label: 'decided-without-decision',
        sql: `select a.workspace_id, a.id,
                     a.status || ' by ' || a.decided_by || ', decision ' || a.decision_id as detail
                from step_approvals a
               where a.status in ('approved', 'rejected')
                 and not exists (
                   select 1 from decisions d
                    where d.workspace_id = a.workspace_id and d.id = a.decision_id
                      and d.decided_by = a.decided_by and d.goal_run_id = a.goal_run_id
                      and d.rationale ->> 'decision' = 'goal_step_approval'
                      and d.rationale ->> 'stepApprovalId' = a.id::text)
               order by a.settled_at desc, a.id desc`,
      },
      {
        label: 'step-not-as-answered',
        sql: `select s.workspace_id, s.id,
                     'step ' || s.step_key || ' is ' || s.status || ', attempt ' || s.attempt_count
                       || ' was ' || coalesce(a.status, 'never asked') as detail
                from step_runs s
                left join step_approvals a
                  on a.workspace_id = s.workspace_id and a.step_run_id = s.id
                 and a.step_attempt = s.attempt_count
               where s.kind = 'approval'
                 and case s.status
                       when 'waiting' then a.status is distinct from 'pending'
                       when 'succeeded' then a.status is distinct from 'approved'
                       when 'failed' then coalesce(a.status, 'none') not in ('rejected', 'expired')
                       else false
                     end
               order by s.updated_at desc, s.id desc`,
      },
      {
        label: 'pending-without-wait',
        sql: `select a.workspace_id, a.id,
                     'asked for attempt ' || a.step_attempt || ', step is ' || s.status
                       || ' at attempt ' || s.attempt_count as detail
                from step_approvals a
                join step_runs s on s.workspace_id = a.workspace_id and s.id = a.step_run_id
               where a.status = 'pending'
                 and (s.status <> 'waiting' or s.attempt_count <> a.step_attempt)
               order by a.created_at desc, a.id desc`,
      },
    ],
    sampleLimit,
  );
}

// -------------------------------------------------------------------------------------------
// I-G17, I-G18, I-G19 — RS3: the requester's word that an achieved goal was not after all.
// -------------------------------------------------------------------------------------------

export async function checkIG17(
  client: PoolClient,
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  return runConditions(
    client,
    'I-G17',
    [
      {
        label: 'not-achieved',
        sql: `select r.workspace_id, r.id,
                     'refutes goal ' || g.id || ', ' || g.status || ' '
                       || coalesce(g.outcome, 'without an outcome') as detail
                from goal_refutations r
                join goal_runs g on g.workspace_id = r.workspace_id and g.id = r.goal_run_id
               where g.status <> 'completed' or g.outcome is distinct from 'achieved'
               order by r.given_at desc, r.id desc`,
      },
    ],
    sampleLimit,
  );
}

export async function checkIG18(
  client: PoolClient,
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  return runConditions(
    client,
    'I-G18',
    [
      {
        label: 'not-the-requester',
        sql: `select r.workspace_id, r.id,
                     'given by ' || r.given_by || ' (' || p.kind || '), requester of goal ' || g.id
                       || ' is ' || g.on_behalf_of as detail
                from goal_refutations r
                join goal_runs g on g.workspace_id = r.workspace_id and g.id = r.goal_run_id
                join principals p on p.workspace_id = r.workspace_id and p.id = r.given_by
               where r.given_by <> g.on_behalf_of or p.kind <> 'human'
               order by r.given_at desc, r.id desc`,
      },
      {
        label: 'withdrawn-by-another',
        sql: `select r.workspace_id, r.id,
                     'given by ' || r.given_by || ', withdrawn by ' || r.withdrawn_by as detail
                from goal_refutations r
               where r.withdrawn_by is not null and r.withdrawn_by <> r.given_by
               order by r.withdrawn_at desc, r.id desc`,
      },
    ],
    sampleLimit,
  );
}

export async function checkIG19(
  client: PoolClient,
  sampleLimit: number,
): Promise<GoalInvariantCheckResult> {
  return runConditions(
    client,
    'I-G19',
    [
      triggersEnabled('guard', [['goal_refutations', 'goal_refutations_guard']]),
      uniqueIndexValid('goal_refutations', 'goal_refutations_live_uidx'),
      {
        label: 'several-in-force',
        sql: `select r.workspace_id, r.goal_run_id as id,
                     count(*) || ' refutations in force' as detail
                from goal_refutations r
               where r.withdrawn_at is null
               group by r.workspace_id, r.goal_run_id
              having count(*) > 1
               order by r.workspace_id, r.goal_run_id`,
      },
    ],
    sampleLimit,
  );
}
