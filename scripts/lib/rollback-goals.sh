#!/bin/sh
# shellcheck shell=sh
# scripts/lib/rollback-goals.sh — sourced by scripts/staging-rehearsal.sh: what becomes of the goals
# a release left when another release's kernel runs on them (its rollback drill, and the apply).
#
# rollback_goals_read <reader> [log] asks the kernel now running — --from's, once its code is back —
# for every goal of the workspaces still active, those the target's acceptance left among them, and
# holds the plan it answers to the one stored. --from's own acceptance does not show this: each run
# makes a workspace of its own and reads only the goals it proposed there, so it passes whatever
# the target left. A plan --from's schema does not know is one it cannot serve (get_goal answers
# 500), or one it answers without the part it does not know.
#
# <reader> is the path of scripts/lib/rollback-goals-read.mjs outside the stack's own checkout:
# --from's may have none. In each workspace holding a goal an owner is added first (bootstrap.js
# add-principal, the operator's CLI; an owner reads every goal of a workspace) — the drill restores
# the database right after — and the keys travel on stdin only. Returns 0 when every goal reads
# whole, printing how many and which fields their plans have; else 1, printing `unread goals …`.
# Either is one line of counts, field names and HTTP statuses: never an id, a key or a text of a
# plan. What docker, psql and the CLI say on stderr goes to [log]. No goal at all is a 1, since
# then nothing was shown.
rollback_goals_read() {
  _rg_log=${2:-/dev/null}
  _rg_spaces=$(_rollback_goals_psql "select id from workspaces where status = 'active' and id in (select workspace_id from goal_runs) order by created_at") || {
    echo "unread goals — cannot list the workspaces holding them"
    return 1
  }
  _rg_in=
  for _rg_ws in $_rg_spaces; do
    _rg_key=$(docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js add-principal \
      --workspace "$_rg_ws" --name rollback-reader --role owner </dev/null 2>>"$_rg_log" |
      awk '/^API key/{getline; print; exit}')
    _rg_plans=$(_rollback_goals_psql "select json_agg(json_build_object('goal', goal_run_id, 'revision', revision, 'plan', plan))::jsonb from plan_revisions where workspace_id = '$_rg_ws'")
    if [ -z "$_rg_key" ] || [ -z "$_rg_plans" ]; then
      echo "unread goals — no owner's key, or no stored plan, for a workspace holding some"
      return 1
    fi
    _rg_in="$_rg_in$_rg_key
$_rg_plans
"
  done
  _rg_out=$(printf '%s' "$_rg_in" | docker compose run --rm --no-deps -T \
    -v "$1:/tmp/rollback-goals-read.mjs:ro" kernel node /tmp/rollback-goals-read.mjs 2>>"$_rg_log" |
    tail -n 1)
  case "$_rg_out" in
    "ok "*) echo "${_rg_out#ok }" ;;
    *) echo "${_rg_out:-unread goals — the reader printed nothing}"; return 1 ;;
  esac
}

# acceptance_left <scenario> <log>: 0 when the acceptance that wrote <log> says its <scenario> left a
# goal behind for the drill (ACCEPT_LEAVE_CHECKPOINT=1). When the list of such goals comes back empty
# all the same, it is the list that is wrong, and the drill has shown nothing.
acceptance_left() {
  grep -q "^PASS $1 .* is left there (ACCEPT_LEAVE_CHECKPOINT=1)" "$2" 2>/dev/null
}

# checkpoints_waiting [log] prints the id of every checkpoint a person has yet to answer in a goal
# that runs, one a line (GO19a; accept-s2-goals.sh S17 leaves one with ACCEPT_LEAVE_CHECKPOINT=1).
# None, and 0, on a database without the table. The ids are for checkpoints_kept, not for a log.
checkpoints_waiting() {
  _rg_log=${1:-/dev/null}
  _rg_has=$(_rollback_goals_psql "select to_regclass('step_approvals') is not null") || return 1
  [ "$_rg_has" = t ] || return 0
  _rollback_goals_psql "select a.id from step_approvals a join goal_runs g on g.workspace_id = a.workspace_id and g.id = a.goal_run_id where a.status = 'pending' and g.status = 'running' order by a.created_at"
}

# checkpoints_kept <ids> [log]: how those checkpoints stand under the kernel now running, which has
# advanced their goals since: `waiting` — goal running, step waiting, request pending — as they were
# left, or `held` — a kernel that does not know the step paused its goal needs_decision and touched
# nothing else. Returns 0 when each is one of the two; else 1, naming how the others stand, `gone`
# when its row is not there any more. One line of counts and statuses.
checkpoints_kept() {
  _rg_log=${2:-/dev/null}
  _rg_ids=$(printf '%s' "$1" | tr -s ' \n' ',,' | sed "s/,\$//; s/,/','/g")
  _rg_stand=$(_rollback_goals_psql "select string_agg(n || ' ' || stand, ', ' order by stand) from (select count(*) as n, case when g.id is null or s.id is null then 'gone' when a.status = 'pending' and s.status = 'waiting' and g.status = 'running' then 'waiting' when a.status = 'pending' and s.status = 'waiting' and g.status = 'paused' and g.pause_reason = 'needs_decision' then 'held' else 'goal ' || g.status || ' step ' || s.status || ' request ' || a.status end as stand from unnest(array['$_rg_ids']::uuid[]) as asked(id) left join step_approvals a on a.id = asked.id left join goal_runs g on g.workspace_id = a.workspace_id and g.id = a.goal_run_id left join step_runs s on s.workspace_id = a.workspace_id and s.id = a.step_run_id group by 2) t") || _rg_stand=
  echo "${_rg_stand:-not read}"
  case "$_rg_stand" in *goal* | *gone* | '') return 1 ;; esac
}

# goals_held [log] prints the id of every goal that stands paused needs_decision after the platform
# looked at its checks and before any step of it had a Task, one a line (RS2; accept-s2-goals.sh S18
# leaves one with ACCEPT_LEAVE_CHECKPOINT=1). None, and 0, on a database without the table. The ids
# are for goals_kept_held, not for a log.
goals_held() {
  _rg_log=${1:-/dev/null}
  _rg_has=$(_rollback_goals_psql "select to_regclass('goal_check_baselines') is not null") || return 1
  [ "$_rg_has" = t ] || return 0
  _rollback_goals_psql "select g.id from goal_runs g where g.status = 'paused' and g.pause_reason = 'needs_decision' and exists (select from goal_check_baselines b where b.workspace_id = g.workspace_id and b.goal_run_id = g.id) and not exists (select from tasks t where t.workspace_id = g.workspace_id and t.goal_run_id = g.id and t.step_run_id is not null) order by g.created_at"
}

# goals_kept_held <ids> [log]: how those goals stand under the kernel now running, which may not know
# why they stopped: `held` — paused needs_decision still, no Task for any step — as they were left.
# Returns 0 when each is; else 1, naming how the others stand, `gone` when its row is not there any
# more. One line of counts and statuses.
goals_kept_held() {
  _rg_log=${2:-/dev/null}
  _rg_ids=$(printf '%s' "$1" | tr -s ' \n' ',,' | sed "s/,\$//; s/,/','/g")
  _rg_stand=$(_rollback_goals_psql "select string_agg(n || ' ' || stand, ', ' order by stand) from (select count(*) as n, case when g.id is null then 'gone' when g.status = 'paused' and g.pause_reason = 'needs_decision' and t.n = 0 then 'held' else 'goal ' || g.status || ' tasks ' || t.n end as stand from unnest(array['$_rg_ids']::uuid[]) as asked(id) left join goal_runs g on g.id = asked.id left join lateral (select count(*) as n from tasks where workspace_id = g.workspace_id and goal_run_id = g.id and step_run_id is not null) t on true group by 2) x") || _rg_stand=
  echo "${_rg_stand:-not read}"
  case "$_rg_stand" in *goal* | *gone* | '') return 1 ;; esac
}

# readings_waiting [log] prints the id of every goal that runs and has a step waiting on a check of
# what its Worker reported against what the platform sees, one still to be made (`observe_compare`,
# OC-1; accept-s2-goals.sh S19 leaves one with ACCEPT_LEAVE_CHECKPOINT=1), one a line. None, and 0, on
# a database that never held such a check. One the platform has given up on is not listed: its goal
# is paused already, as the other release is to leave it. The ids are for readings_kept, not for a log.
readings_waiting() {
  _rg_log=${1:-/dev/null}
  _rg_has=$(_rollback_goals_psql "select to_regclass('step_acceptance_checks') is not null") || return 1
  [ "$_rg_has" = t ] || return 0
  _rollback_goals_psql "select g.id from goal_runs g where g.status = 'running' and exists (select from step_runs s join step_acceptance_checks c on c.workspace_id = s.workspace_id and c.step_run_id = s.id where s.workspace_id = g.workspace_id and s.goal_run_id = g.id and s.superseded_in_revision is null and s.status = 'waiting' and s.waiting_reason = 'acceptance' and c.kind = 'observe_compare' and c.status = 'pending') order by g.created_at"
}

# readings_kept <ids> [log]: how those goals stand under the kernel now running, which has had the
# time of its own acceptance to find that it makes no such check: `held` — paused needs_decision, the
# step still waiting, its check set aside unmade by that pause (`superseded`; one the target had
# still made or given up on is not) and none pending — for a person to resume once the target is
# back. Returns 0 when each is; else 1, naming how the others stand, `gone` when its row is not there
# any more. One line of counts and statuses.
readings_kept() {
  _rg_log=${2:-/dev/null}
  _rg_ids=$(printf '%s' "$1" | tr -s ' \n' ',,' | sed "s/,\$//; s/,/','/g")
  _rg_stand=$(_rollback_goals_psql "select string_agg(n || ' ' || stand, ', ' order by stand) from (select count(*) as n, case when g.id is null then 'gone' when g.status = 'paused' and g.pause_reason = 'needs_decision' and c.aside > 0 and c.pending = 0 then 'held' else 'goal ' || g.status || ' checks pending ' || c.pending || ' set aside ' || c.aside end as stand from unnest(array['$_rg_ids']::uuid[]) as asked(id) left join goal_runs g on g.id = asked.id left join lateral (select count(*) filter (where k.status = 'pending') as pending, count(*) filter (where k.status = 'superseded' and k.kind = 'observe_compare') as aside from step_runs s join step_acceptance_checks k on k.workspace_id = s.workspace_id and k.step_run_id = s.id where s.workspace_id = g.workspace_id and s.goal_run_id = g.id and s.superseded_in_revision is null and s.status = 'waiting' and k.round = (select max(l.round) from step_acceptance_checks l where l.workspace_id = s.workspace_id and l.step_run_id = s.id)) c on true group by 2) x") || _rg_stand=
  echo "${_rg_stand:-not read}"
  case "$_rg_stand" in *goal* | *gone* | '') return 1 ;; esac
}

# compaction_refused <result> <apply log>: 0 when all that --from's apply left undone is its
# observation compaction, and that refused because the target's schema has foreign keys into
# `observations` it does not check (goal 0029): it deleted nothing, and would refuse again on this
# schema. Prints those keys. Any other result is a 1, printing nothing. Read from the compaction's
# own log beside the apply's: compose ends it with an empty line when the command fails, and the
# last line is all the apply's log quotes.
compaction_refused() {
  [ "$1" = degraded=observations-compaction ] || return 1
  _rg_keys=$(sed -n 's/^compact-observations: .*refusing to run — foreign keys into observations this compaction does not check: \(.*\)\. Extend condition .*/\1/p' "${2%.log}-compaction.log" 2>/dev/null | tail -n 1)
  [ -n "$_rg_keys" ] || return 1
  printf '%s\n' "$_rg_keys"
}

# One statement over the stack's own psql, its rows bare.
_rollback_goals_psql() {
  printf '%s\n' "$1" | docker compose exec -T postgres sh -c \
    'psql -qAtX -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' 2>>"$_rg_log"
}
