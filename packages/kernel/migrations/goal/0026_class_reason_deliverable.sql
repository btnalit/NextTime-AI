-- module: goal, version: 0026
--
-- Two more reasons a planner revision is `major` (A3, docs/plan-2026-12-23.md §5.1; GO19).
--
-- `goal_planning_rounds.class_reasons` holds why the platform left a revision the goal planner
-- proposed to the requester (goal/0015, `@nexttime/shared` `PlannerRevisionMajorReason`). Two codes
-- the code knows were not on the database's list, so a round that settles with one was refused:
--
--   - `deliverable_changed` (A3): the revision names another step or field as what the goal hands
--     its requester;
--   - `approval_step_changed` (GO19): it changes, drops or goes around an approval step. No plan
--     holds one yet.
--
-- Only `goal_planning_class_reasons_valid` changes, and only its list of codes: every row it took
-- it still takes, so nothing is re-checked.
--
-- Rolling back (docs/runbooks/release.md §6): code only. The previous release reads both codes and
-- writes neither. To remove the schema as well, only while no round carries either code: restore
-- the function as in goal/0015, then
-- `delete from schema_migrations where module = 'goal' and version = 26`.
--
-- Cross-process bootstrap lock: the goal module's key (goal/0001).
select pg_advisory_xact_lock(7241000701);

create or replace function goal_planning_class_reasons_valid(reasons jsonb) returns boolean
language sql immutable as $$
  select jsonb_typeof(reasons) = 'array'
     and jsonb_array_length(reasons) <= 200
     and not exists (
       select 1 from jsonb_array_elements(reasons) r
        where jsonb_typeof(r) <> 'object'
           or (r ->> 'code') is null
           or (r ->> 'code') not in (
                'goal_acceptance_changed', 'step_acceptance_changed', 'execution_step',
                'gate_added', 'admission_blocked', 'stops_live_work', 'unresolvable',
                'approval_step_changed', 'deliverable_changed')
           or (r ? 'stepKey' and jsonb_typeof(r -> 'stepKey') not in ('string', 'null'))
           or exists (select 1 from jsonb_object_keys(r) k
                       where k not in ('code', 'stepKey', 'capabilities', 'gates'))
           or exists (select 1 from jsonb_each(r) e
                       where e.key in ('capabilities', 'gates')
                         and (jsonb_typeof(e.value) <> 'array'
                              or exists (select 1 from jsonb_array_elements(e.value) v
                                          where jsonb_typeof(v) <> 'string'))));
$$;
