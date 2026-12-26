-- module: worker, version: 0017
--
-- 0017_worker_run_skill_prompt (legacy 1238): whether a WorkerRun was started with the text of a
-- Skill it loaded in its system prompt. The kernel puts the text of the Skills a run mounts there
-- (`application/task/skill-prompt.ts`), as many whole ones as fit; a Skill that does not fit is
-- only listed by name, and its Worker opens the file or does not.
--
--   * `worker_run_skills.prompt_placement` — `in_prompt`: the text of `skill_version` was in the
--     system prompt the kernel started the run with; `over_limit`: it did not fit and was left out
--     whole. Written with the row, in the transaction that creates the run; the application role
--     has no update grant on this table (worker/0004), so it never changes. `null`: a run from
--     before this column, or one started without a system prompt of its own.
--
-- No backfill: no earlier run had a Skill's text in its prompt, which is what `null` reads as.
--
-- Reversible: the previous release neither writes nor reads the column, and its runs leave it null,
-- which is true of them. To remove it: `alter table worker_run_skills drop column
-- prompt_placement`, then `delete from schema_migrations where module = 'worker' and version = 17`.
--
-- Advisory lock: the worker module's key, as 0001–0016.
select pg_advisory_xact_lock(7241000501);

alter table worker_run_skills
  add column if not exists prompt_placement text
    check (prompt_placement in ('in_prompt', 'over_limit'));
