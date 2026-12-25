#!/bin/sh
# shellcheck shell=sh
# scripts/lib/rollback-goals.sh — sourced by scripts/staging-rehearsal.sh (its rollback drill).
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

# One statement over the stack's own psql, its rows bare.
_rollback_goals_psql() {
  printf '%s\n' "$1" | docker compose exec -T postgres sh -c \
    'psql -qAtX -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' 2>>"$_rg_log"
}
