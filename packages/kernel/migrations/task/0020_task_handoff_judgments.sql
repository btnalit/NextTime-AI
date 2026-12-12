-- module: task, version: 0020
--
-- A Task that reported unfinished items gets one judgment of whether it stopped near its token
-- budget (legacy 967 stage 3, wave W3-1; docs/tool-result-and-budget-design-2026-11-27.md §4.6
-- 「到线由内核判」). This wave only records the judgment; nothing starts a next segment yet.
--
-- When a Worker reports its result with `unfinished` (the result contract's list of what is still
-- to do) for a Task the platform would continue (a top-level delegation or a goal step: its run has
-- no parent run and the Task has no `purpose`), the transaction that accepts the report inserts a
-- pending row here and enqueues a `TaskHandoffReported` outbox event that the dispatcher holds back
-- ten seconds, so the usage of the run's last calls has arrived. The event's consumer
-- (application/task/handoff.ts) locks the Task row, the same lock usage recording and child budget
-- lending take, and writes the judgment into the row once: the numbers it used and its verdict.
-- Anything that later needs the verdict reads this row and never works it out again.
--
--   - `worker_run_id`: the run that reported; the judgment reads its session's latest calls.
--   - `reported_at`: when the report was accepted; `judged_at` null while the judgment is pending.
--   - `token_budget`, `tokens_counted`: the Task's, as they stood under the lock (`token_budget`
--     null for a Task with no budget, judged `no_budget`).
--   - `recent_counted`: the counted amounts of the run's latest calls, latest first, at most three.
--   - `share_threshold_permille`, `recent_multiple`: the thresholds the judgment applied. Near the
--     line is: what is left is less than `share_threshold_permille`/1000 of the budget
--     (`budget_share`), or else less than `recent_multiple` times the largest of `recent_counted`
--     (`recent_calls`). Otherwise `not_near`.
--
-- What holds:
--   - one judgment per Task (the primary key);
--   - a row is pending when inserted, and every judged column is set together, once
--     (`task_handoff_judgments_state`, `task_handoff_judgments_guard`); what identifies the row
--     never changes;
--   - the recorded verdict is the one its recorded numbers and thresholds give
--     (`task_handoff_judgments_guard`), so the row explains itself.
--
-- Rolling back (docs/runbooks/release.md §6). Code alone may roll back, and the table stays: the
-- previous release's kernel never names it, and marks a `TaskHandoffReported` event it finds in the
-- outbox dispatched, since it has no consumer for it. Its result contract does not know `unfinished`
-- and refuses a report that carries it, naming the field; only a Worker started before the rollback
-- offers the field to its model, and it may report again without it. To remove the
-- schema as well, with the kernel stopped: `drop table task_handoff_judgments; drop function
-- task_handoff_judgments_guard();`, then `delete from schema_migrations where module = 'task' and
-- version = 20`.
--
-- Runner ordering / advisory lock: same module (`task`), same key as 0001–0019.
select pg_advisory_xact_lock(7241000401);

create table if not exists task_handoff_judgments (
  workspace_id uuid not null,
  task_id uuid not null,
  worker_run_id uuid not null,
  reported_at timestamptz not null default now(),
  judged_at timestamptz,
  token_budget bigint,
  tokens_counted bigint,
  recent_counted bigint[],
  share_threshold_permille smallint,
  recent_multiple smallint,
  near_line boolean,
  reason text,
  primary key (workspace_id, task_id),
  foreign key (workspace_id, task_id) references tasks (workspace_id, id),
  foreign key (workspace_id, worker_run_id) references worker_runs (workspace_id, id),
  constraint task_handoff_judgments_state check (
    (
      judged_at is null
      and token_budget is null
      and tokens_counted is null
      and recent_counted is null
      and share_threshold_permille is null
      and recent_multiple is null
      and near_line is null
      and reason is null
    )
    or (
      judged_at is not null
      and (token_budget is null or token_budget >= 0)
      and tokens_counted is not null
      and tokens_counted >= 0
      and recent_counted is not null
      and cardinality(recent_counted) <= 3
      and array_position(recent_counted, null) is null
      and 0 <= all (recent_counted)
      and share_threshold_permille between 1 and 1000
      and recent_multiple between 1 and 100
      and near_line is not null
      and reason in ('budget_share', 'recent_calls', 'not_near', 'no_budget')
      and (reason = 'no_budget') = (token_budget is null)
      and near_line = (reason in ('budget_share', 'recent_calls'))
    )
  )
);

create or replace function task_handoff_judgments_guard() returns trigger
  language plpgsql as $$
declare
  left_over numeric;
  largest_recent numeric;
  expected text;
begin
  if tg_op = 'INSERT' then
    if new.judged_at is not null then
      raise exception 'task_handoff_judgments: a handoff is recorded pending and judged afterwards';
    end if;
    return new;
  end if;
  if new.workspace_id is distinct from old.workspace_id
     or new.task_id is distinct from old.task_id
     or new.worker_run_id is distinct from old.worker_run_id
     or new.reported_at is distinct from old.reported_at then
    raise exception 'task_handoff_judgments: which Task and run reported, and when, never changes';
  end if;
  if old.judged_at is not null then
    raise exception 'task_handoff_judgments: a handoff is judged once';
  end if;
  if new.judged_at is null then
    return new;
  end if;
  if new.token_budget is null then
    expected := 'no_budget';
  else
    left_over := new.token_budget::numeric - new.tokens_counted::numeric;
    select coalesce(max(v), 0) into largest_recent from unnest(new.recent_counted) as v;
    if left_over * 1000 < new.token_budget::numeric * new.share_threshold_permille then
      expected := 'budget_share';
    elsif left_over < new.recent_multiple * largest_recent then
      expected := 'recent_calls';
    else
      expected := 'not_near';
    end if;
  end if;
  if new.reason is distinct from expected then
    raise exception 'task_handoff_judgments: the verdict % does not follow from the recorded numbers (they give %)',
      new.reason, expected;
  end if;
  return new;
end;
$$;

drop trigger if exists task_handoff_judgments_guard on task_handoff_judgments;
create trigger task_handoff_judgments_guard
  before insert or update on task_handoff_judgments
  for each row execute function task_handoff_judgments_guard();

alter table task_handoff_judgments enable row level security;

drop policy if exists task_handoff_judgments_workspace_isolation on task_handoff_judgments;

create policy task_handoff_judgments_workspace_isolation on task_handoff_judgments
  for all
  using (workspace_id = app_workspace())
  with check (workspace_id = app_workspace());

grant select, insert on task_handoff_judgments to nexttime_app;
grant update (
  judged_at,
  token_budget,
  tokens_counted,
  recent_counted,
  share_threshold_permille,
  recent_multiple,
  near_line,
  reason
) on task_handoff_judgments to nexttime_app;
