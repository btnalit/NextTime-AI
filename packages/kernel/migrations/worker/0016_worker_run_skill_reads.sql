-- module: worker, version: 0016
--
-- 0016_worker_run_skill_reads (legacy 1238): whether a Skill a WorkerRun loaded was read by its
-- Worker. `worker_run_skills` (worker/0004) says which published versions were put in the run's
-- container; the runtime shows a Worker only each Skill's name and description, and the Skill's text
-- reaches it when the Worker opens the file. A run that never did says nothing about that version's
-- text, so `get_skill_stats` counts it apart.
--
--   * `worker_run_skill_reads` — one row per loaded Skill a run opened, naming the tool call that
--     did. Written by the kernel from the tool calls the run's runtime reports
--     (`report_tool_calls`; `application/task/skill-reads.ts` has the rule), in the transaction
--     that stores them. As trustworthy as those records (task/0016): the runtime's account, not
--     something the kernel saw. Append-only; the first read stands.
--   * the key to `worker_run_skills`: only a Skill the run loaded can be read in it. A draft is
--     never in that table, so a trial of one has no row here either.
--   * no key to `worker_run_tool_calls`: a run keeps at most 200 of those, and a later call that
--     read a Skill did read it.
--
-- No row is not "not read": a run whose runtime reported no tool calls, or has not ended, is
-- unknown. That is derived when read, never stored.
--
-- Backfill: the runs whose tool calls are on record (task/0016, v0.70.0 on), from the arguments as
-- recorded. A finished `read` or `bash` call that names the Skill's file counts; those records are
-- previews, so the result's text, which the kernel compares from here on, is not looked at.
-- Re-running inserts nothing twice.
--
-- Reversible: a new table nothing earlier reads or writes; the previous release runs on this schema
-- unchanged (its runs then leave no row here, and read as not read once this release is back). To
-- remove it as well: `drop table worker_run_skill_reads`, then
-- `delete from schema_migrations where module = 'worker' and version = 16`.
--
-- Advisory lock: the worker module's key, as 0001–0015.
select pg_advisory_xact_lock(7241000501);

create table if not exists worker_run_skill_reads (
  workspace_id uuid not null,
  worker_run_id uuid not null,
  skill_id uuid not null,
  tool_call_id text not null check (char_length(tool_call_id) between 1 and 1280),
  recorded_at timestamptz not null default now(),
  primary key (workspace_id, worker_run_id, skill_id),
  foreign key (workspace_id, worker_run_id, skill_id)
    references worker_run_skills (workspace_id, worker_run_id, skill_id)
);

alter table worker_run_skill_reads enable row level security;

drop policy if exists worker_run_skill_reads_workspace_isolation on worker_run_skill_reads;

-- Workspace-only, like `worker_run_skills`: read through `get_task`, which applies `taskVisibleTo`
-- first, and as counts through `get_skill_stats`.
create policy worker_run_skill_reads_workspace_isolation on worker_run_skill_reads
  for all
  using (workspace_id = app_workspace())
  with check (workspace_id = app_workspace());

grant select, insert on worker_run_skill_reads to nexttime_app;

insert into worker_run_skill_reads
  (workspace_id, worker_run_id, skill_id, tool_call_id, recorded_at)
select distinct on (l.workspace_id, l.worker_run_id, l.skill_id)
       l.workspace_id, l.worker_run_id, l.skill_id, c.tool_call_id, c.reported_at
  from worker_run_skills l
  join skills s
    on s.workspace_id = l.workspace_id and s.id = l.skill_id and s.version = l.skill_version
  join worker_run_tool_calls c
    on c.workspace_id = l.workspace_id and c.worker_run_id = l.worker_run_id
 where c.content ->> 'name' in ('read', 'bash')
   and c.content ->> 'outcome' = 'done'
   and strpos(c.content -> 'args' ->> 'text', '/' || s.name || '/SKILL.md') > 0
 order by l.workspace_id, l.worker_run_id, l.skill_id, c.sequence
on conflict do nothing;
