-- Legacy 1186 preflight: read-only, counts only, safe to run before the release's images are
-- pulled — feed this file to psql on the platform database (`psql -U nexttime -d nexttime
-- -v ON_ERROR_STOP=1 < <this file>`). From that release on, a report's Facts are refused one by one
-- when the capabilities declared for its Worker leave out assert_fact (fact-declaration.ts). These
-- are the places that spelled out a list without it. A definition that is to go on writing Facts
-- needs a new version with assert_fact in its capabilities; a step, a revision of its goal's plan.
begin transaction read only;

-- 1. Published Worker definitions: how many versions, and for how many of them a report wrote a Fact
--    in the last 30 days — the ones that lose something, at most: a goal step's own list goes before
--    its definition's.
with affected as (
  select workspace_id, id, version
    from worker_definitions
   where kind = 'worker' and status = 'published'
     and jsonb_typeof(definition -> 'capabilities') = 'array'
     and not definition -> 'capabilities' ? 'assert_fact'
)
select count(*) as published_versions,
       count(*) filter (where exists (
         select 1 from tasks t
          where t.workspace_id = a.workspace_id
            and t.worker_definition_id = a.id and t.worker_definition_version = a.version
            and t.completed_at > now() - interval '30 days'
            and jsonb_typeof(t.result -> 'factIds') = 'array'
            and jsonb_array_length(t.result -> 'factIds') > 0
       )) as wrote_facts_30d
  from affected a;

-- 2. Goals that have not ended: the steps of the plan in force (the latest one, for a goal still to
--    be confirmed) whose own list leaves it out, and how many goals hold them.
select count(*) as steps, count(distinct g.id) as goals
  from goal_runs g
  join plan_revisions r
    on r.workspace_id = g.workspace_id and r.goal_run_id = g.id
   and r.revision = coalesce(g.current_revision, (
         select max(m.revision) from plan_revisions m
          where m.workspace_id = g.workspace_id and m.goal_run_id = g.id))
 cross join lateral jsonb_array_elements(r.plan -> 'steps') s
 where g.status not in ('completed', 'failed', 'cancelled')
   and jsonb_typeof(s -> 'spec' -> 'capabilities') = 'array'
   and not s -> 'spec' -> 'capabilities' ? 'assert_fact';

rollback;
