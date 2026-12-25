#!/bin/sh
# scripts/journey-recheck.sh — holds a finished read-only journey to what the docker gate answered its
# Workers, hours or days later, without reading Docker and without a model.
#
#   sh scripts/journey-recheck.sh <goal id> patrol|images|logs|watch [--parked <container>]... [--project <compose project>]
#
#   <goal id>  whole, or its first 8 characters or more
#   --parked   a container the prompt named as long stopped (patrol, watch)
#   --project  the compose project the prompt asked about (logs)
#
# The basis is the Observation the platform stores of every gate call of a Worker
# (application/task/gate-observation.ts), not Docker now. RESULT= is one of
#   match      nothing in the output or the report differs from the stored answers
#   mismatch   something does: one PROBLEM= line each
#   unchecked  no difference found, but part of it could not be told: see the UNCHECKED= lines
# COVERED= says how much there was to go by. UNCHECKED= always lists credentials: they are masked before anything is stored.
#
# Read only: one psql in read-only transactions, and a node in the running kernel container that is
# given the check as text and gets no connection. It writes nothing back and confirms nothing — the
# requester still does. Exit 0 whatever the result, 1 when it could not run.
#
# PROBLEM lines name containers of this host: keep the output out of the repository
# (docs/private/ on a host).
set -eu
cd "$(dirname "$0")/.."

usage() {
  sed -n '4,8p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 1
}

[ "$#" -ge 2 ] || usage
goal=$1
journey=$2
shift 2
case "$goal" in
  *[!0-9a-f-]*) usage ;;
esac
[ "${#goal}" -ge 8 ] || usage
case "$journey" in
  patrol | images | logs | watch) : ;;
  *) usage ;;
esac
parked="" project=""
while [ "$#" -ge 2 ]; do
  case "$1" in
    --parked) parked="$parked $2" ;;
    --project) project=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[ "$#" -eq 0 ] || usage
[ "$journey" != logs ] || [ -n "$project" ] || { echo "logs needs --project" >&2; exit 1; }

psql_ws() {
  docker compose exec -T -e PGOPTIONS='-c default_transaction_read_only=on' postgres \
    psql -U nexttime -d nexttime -v ON_ERROR_STOP=1 -qtAc "$1" </dev/null
}

. scripts/lib/accept-s2-journeys.sh

found=$(psql_ws "select workspace_id || ' ' || id from goal_runs where id::text like '$goal%' limit 2")
case "$found" in
  "") echo "no goal $goal" >&2; exit 1 ;;
  *"
"*) echo "more than one goal starts with $goal: give more of its id" >&2; exit 1 ;;
esac
WORKSPACE_ID=${found%% *} goal=${found#* }
# Only the answers the accepted output was written from: each step's current attempt, as the kernel's own
# statistics count it (readJudgedStepTasks) — an earlier attempt read the host at another time.
answers=$(psql_ws "select 'S ' || jsonb_build_object('operation', a.metadata->>'operation', 'gate', a.metadata->>'gatekeeperId', 'payload', o.content->'payload', 'truncated', coalesce(o.content->'truncated', 'false'))::text
  from tasks t
  join step_runs s on s.workspace_id = t.workspace_id and s.id = t.step_run_id and s.status <> 'superseded' and t.step_attempt = s.attempt_count
  join activities a on a.workspace_id = t.workspace_id and a.kind = 'worker_gate_call' and a.metadata->>'taskId' = t.id::text
  join observations o on o.workspace_id = a.workspace_id and o.activity_id = a.id
  where t.workspace_id = '$WORKSPACE_ID' and t.goal_run_id = '$goal' and o.content->>'status' = 'ok'
    and a.metadata->>'operation' in ('containers.list', 'container.logs_tail')
  order by o.created_at, o.id")
told=$(journey_goal_json "$goal" | tr -d '\n')

{
  printf 'M stored\nJ %s\nR %s\n' "$journey" "$project"
  for name in $parked; do printf 'K %s\n' "$name"; done
  printf '%s\nG %s\n' "$answers" "$told"
} | docker compose exec -T kernel node --input-type=module -e "$(cat deploy/accept/journey-check.mjs)"
