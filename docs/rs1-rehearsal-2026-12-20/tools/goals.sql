with ws as (select id from workspaces where name='rs1-ops'),
g as (select * from goal_runs where workspace_id=(select id from ws)),
ar as (select t.goal_run_id gid, a.id, a.status, a.blast_radius, a.requested_at, a.approval_decision_id
       from action_requests a join worker_runs w on w.id=a.parent_worker_run_id join tasks t on t.id=w.task_id where t.goal_run_id is not null),
dec as (select d.goal_run_id gid, count(*) n from decisions d where d.goal_run_id is not null group by 1),
ard as (select ar.gid, count(*) n, extract(epoch from avg(d.decided_at - ar.requested_at))::int avg_s from ar join decisions d on d.id=ar.approval_decision_id group by 1),
st as (select goal_run_id gid, count(*) steps, sum(attempt_count) attempts, string_agg(step_key||':'||status||coalesce('/'||failure_category,''),' ') detail from step_runs group by 1),
tk as (select goal_run_id gid, count(*) tasks, sum(tokens_used) tokens, string_agg(distinct purpose,'+') purposes from tasks where goal_run_id is not null group by 1),
acc as (select goal_run_id gid, max(round) rounds, string_agg(distinct check_key||'='||status, ' ') checks from goal_acceptance_checks group by 1)
select g.id, to_char(g.created_at,'HH24:MI:SS') created, to_char(g.confirmed_at,'HH24:MI:SS') confirmed, to_char(g.ended_at,'HH24:MI:SS') ended,
 extract(epoch from (g.ended_at-g.confirmed_at))::int run_s, g.status, coalesce(g.outcome,''), coalesce(g.outcome_basis,''), g.current_revision-1 revisions,
 coalesce(st.steps,0), coalesce(st.attempts,0), coalesce(st.detail,''),
 (select count(*) from ar where ar.gid=g.id) actions,
 (select string_agg(status||'('||blast_radius||')',' ') from ar where ar.gid=g.id) action_status,
 coalesce(ard.n,0) approval_decisions, coalesce(ard.avg_s,0) avg_decision_s, coalesce(dec.n,0) goal_decisions,
 coalesce(tk.tasks,0), coalesce(tk.tokens,0), coalesce(tk.purposes,''), coalesce(acc.rounds,0), coalesce(acc.checks,''), replace(g.statement,'|','/')
from g left join st on st.gid=g.id left join tk on tk.gid=g.id left join ard on ard.gid=g.id left join dec on dec.gid=g.id left join acc on acc.gid=g.id
order by g.created_at;
