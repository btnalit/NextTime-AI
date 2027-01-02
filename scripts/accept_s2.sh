#!/bin/sh
# accept_s2.sh — S2 acceptance script (docs/development-tasks.md S2.12; design doc §14/§15-style
# verification, extended for S2). POSIX sh, run ON THE HOST from the checkout root — same
# conventions as scripts/accept_s1.sh (this script's structural template): every docker compose
# run/exec carries </dev/null, a mounted driver script drives every kernel interaction from inside
# a throwaway kernel-image container (the host has no node/corepack), secrets are held only in
# shell variables and printed only via redact(), and no temp file is ever written (the driver is
# a checked-in file mounted by path).
#
# Usage:
#   sh scripts/accept_s2.sh [--keep]
#   ACCEPT_DISRUPTIVE=1 sh scripts/accept_s2.sh [--keep]   # also goal scenarios S12 and S2, which interrupt service
#   sh scripts/accept_s2.sh --real <provider/model> [--runs N] [--extended] [--keep]   # W7 real-model mode
#   sh scripts/accept_s2.sh --real <provider/model> --journeys [--runs N] [--keep]     # its goal journeys
#        [--journey-templates <dir> [--skill-addendum <file>]]                         # the skill screen
#        [--house-rule [--skill-addendum <file>]]                                      # its patrol with a rule of the house
#   sh scripts/accept_s2.sh --real <provider/model> --documents [--runs N] [--keep]    # PDFs in a chat
#   ssh <TARGET_HOST> 'cd <CODE_DIR> && sh scripts/accept_s2.sh' </dev/null
#
# --real <provider/model>: leave the deployed (real) provider in place, pin the entry agent and
# the ops-runner Worker to that models.json id, and replace the fake-scripted steps 2/3/4/5/7
# with outcome-judged scenarios repeated --runs times (default 3) — see the "W7 real-model mode"
# section below and docs/runbooks/host-accept-real-model.md. Never defaults the model. Proposing
# a goal from chat, choosing a goal for dependent steps when nobody asks for one, one evaluation
# trial and one draft evaluation run there too
# (scripts/lib/accept-s2-real-goal-eval.sh), and so does the admin agent ticket journey once —
# asked in plain words, judged by how far it got, never failing the run for a model miss — while
# the kernel has ADMIN_AGENT_ENABLED on (scripts/lib/accept-s2-real-admin-agent.sh).
# --extended (with --real): also the scenarios in the "--extended" section — memory across an
# entry-container restart, stop mid-Turn, a rejected approval, docker observe, a Worker's own
# egress, two principals at once — each --runs times. Roughly triples the real-model spend.
# --journeys (with --real, not with --extended): instead of those scenarios, the read-only
# journeys — the prompts of deploy/accept-s2/journeys/ sent to the entry agent, each goal confirmed,
# run, checked against Docker itself and given the requester's word only when the check passes
# (scripts/lib/accept-s2-real-journeys.sh; docs/runbooks/host-accept-real-model.md §10).
# --documents (with --real, neither of the two above): only the questions about a PDF sent in a chat
# (scripts/lib/accept-s2-documents.sh; docs/runbooks/host-accept-real-model.md §12).
#
# ACCEPT_JOURNEYS=1: the fake path also runs the journey scenarios (scripts/lib/
# accept-s2-journeys.sh), which plant six throwaway containers in Docker, some of them unhealthy
# or failed on purpose; without it they are left out with one NOTE line.
# scripts/staging-rehearsal.sh sets it; not meant for the production host.
#
# ACCEPT_DISRUPTIVE=1: the fake path also runs goal scenarios S12 (locks a goal's row for up to
# 90 s) and S2 (SIGKILLs the kernel twice, restarts worker-supervisor); without it they are left
# out with one NOTE line. scripts/staging-rehearsal.sh sets it; on the production host only in the
# window, once victor has agreed on the spot (docs/runbooks/host-accept-s2.md §2).
#
# The admin agent scenario (S11 AA4d, scripts/lib/accept-s2-admin-agent.sh) runs on the fake path,
# the admin agent ticket journey under the real model with --real
# (scripts/lib/accept-s2-real-admin-agent.sh), each only while the kernel has ADMIN_AGENT_ENABLED on
# (secrets/kernel.env; this script never sets it); otherwise one NOTE line.
# ACCEPT_REQUIRE_ADMIN_AGENT=1 makes the switch being off a FAIL — scripts/staging-rehearsal.sh
# sets both.
#
# The scheduled task scenario (S11 C-006 TR3, scripts/lib/accept-s2-triggers.sh) runs on the fake
# path while the platform has scheduled tasks on. With them off it runs only with
# ACCEPT_TRIGGERS=1, turning them on through this run's platform administrator and off again once
# its run has started, about a minute (cleanup turns them off if it stops before); otherwise one
# NOTE line. scripts/staging-rehearsal.sh sets it; on the production host only once the maintainer
# has agreed on the spot (docs/runbooks/host-accept-s2.md).
#
# ACCEPT_COMPACTION=1: a conversation reaches the provider's compaction line in the middle of a Turn
# (legacy 1193, scripts/lib/accept-s2-compaction.sh), on the fake path and with --real: the line is
# lowered to 40,000 tokens for some minutes and put back; without it one NOTE line.
# scripts/staging-rehearsal.sh sets it; not meant for the production host.
#
# The image scenario (S11 C-005 AT3, scripts/lib/accept-s2-images.sh) runs first on the fake path,
# and with --real while the model under test is marked as taking images, each while the platform
# has attachments and images on. With them off it runs only with ACCEPT_ATTACHMENTS=1, turning them
# on through this run's platform administrator and back as they were once its last upload is
# answered (cleanup puts them back if it stops before); otherwise one NOTE line.
# scripts/staging-rehearsal.sh sets it; on the production host only once the maintainer has agreed
# on the spot (docs/runbooks/host-accept-s2.md).
#
# The document scenario (S11 C-005 AT4e, scripts/lib/accept-s2-documents.sh) runs right after it on
# the fake path: first, always and read-only, the attachment-parser container as compose made it
# (running, no network, its limits; never `docker exec`); then, while the platform has attachments
# and documents on — or with ACCEPT_ATTACHMENTS=1, turning them on the same way and back once its
# Turn is answered — a two-page PDF read by the parser, its pages read back, sent in a message, and
# with documents off again refused while the ready one still reads; otherwise one NOTE line. With
# --real its three questions are asked of the real model, under the same switches.
#
# The docker gate changes only the compose projects a platform administrator listed on its instance
# (legacy 1153). The container restarted here runs in a project of its own; the run lists that one
# project beside whatever is listed and takes it off again at the end, a list that was never set
# back to never set (scripts/lib/restart-target.sh).
#
# --keep skips removing the accept-s2 fixture containers (leaves the fixtures/gates/workspace up
# for inspection). --keep does not skip the fake-provider restore below — the EXIT trap always
# runs.
#
# Preconditions (see docs/runbooks/host-accept-s2.md for the full walkthrough):
#   - `docker compose --profile test up -d` already running plus `docker compose up -d
#     gatekeeper-docker`. The script switches llm-proxy / worker-supervisor / fake-llm to the fake
#     provider itself via deploy/accept/docker-compose.fake.yml (and restarts the kernel on its
#     catalog: publishing the ops-runner checks its model there, legacy 302) and restores
#     production wiring from an EXIT trap, so ${NEXTTIME_DATA}/config/llm-providers.yaml and
#     ${NEXTTIME_DATA}/models/models.json are never modified — no manual provider switch is
#     needed before or after.
#   - this release's gate-host image is on the host (scripts/pull-images.sh or build-images.sh);
#     preflight builds the three bare fixtures and runs the two accept-s2 gates on that image.
#   - `docker compose build worker-runtime` (profile build-only) has produced
#     `nexttime-ai-worker-runtime` — step 6's fallback env/egress probe runs that image directly.
#
# Toolset: identical rationale to accept_s1.sh's own header comment — every kernel interaction
# (chat WS, and here also every `POST /api/cap/<name>` capability call) runs through the shared
# driver, deploy/accept/driver.mjs, bind-mounted read-only into a throwaway `kernel`-image
# container by the shared `run_driver` helper in scripts/lib/ (see that file's own header comment for
# the exact `docker compose run` invocation — no temp file), talking to the real running kernel
# over the `control` network
# (`http://kernel:8080/...`, `ws://kernel:8080/ws`) — not through caddy's self-signed TLS,
# same reasoning as accept_s1.sh's own header comment (this script has no single "the one step
# that deliberately goes through caddy" the way accept_s1.sh's explain_step does; every capability
# call here uses the same internal path uniformly, matching docs/runbooks/host-gatekeepers.md's own
# `docker compose exec -T kernel node -e "fetch('http://localhost:8080/...')"` precedent — the
# difference being `run --rm --no-deps` + the service DNS name `kernel`, not `exec` inside the
# already-running container + `localhost`, because this script's driver runs in its *own* fresh
# container each invocation, same as accept_s1.sh's own driver invocation).
#
# JSON handling: this script has no `jq` dependency (not guaranteed present on the target host) —
# every capability-call/chat-history result that needs field extraction is parsed with a real
# `JSON.parse()` *inside* the same driver.mjs invocation that made the call (an optional trailing
# argv element is a JS expression evaluated against the parsed body, bound to `d`) rather than
# shell regex against raw JSON text — see driver.mjs's own header comment.
#
# Confidentiality (repo is public): the SSH private key, the HTTP gate's ConnectedAccount store
# key, and the fixture API bearer token are all generated at run time into
# ${NEXTTIME_DATA}/accept-s2/ (a real path outside the repo checkout — see host-accept-s2.md
# "cleanup"), never written into any file under the repo; API keys and the bearer token are held
# only in shell variables for this process's lifetime and only ever printed via redact().

set -u

KEEP=0
REAL=0
REAL_MODEL=""
RUNS=3
EXTENDED=0
JOURNEYS=0
DOCUMENTS=0
REAL_SCREEN=0
JOURNEY_TEMPLATES=""
SKILL_ADDENDUM=""
HOUSE_RULE=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1 ;;
    --extended) EXTENDED=1 ;;
    --journeys) JOURNEYS=1 ;;
    --documents) DOCUMENTS=1 ;;
    --journey-templates)
      [ "$#" -ge 2 ] || { echo "accept_s2: --journey-templates needs <dir>" >&2; exit 1; }
      REAL_SCREEN=1
      JOURNEY_TEMPLATES=$2
      shift
      ;;
    --house-rule)
      HOUSE_RULE=1
      REAL_SCREEN=1
      JOURNEY_TEMPLATES=deploy/accept-s2/house-rule
      ;;
    --skill-addendum)
      [ "$#" -ge 2 ] || { echo "accept_s2: --skill-addendum needs <file>" >&2; exit 1; }
      SKILL_ADDENDUM=$2
      shift
      ;;
    --real)
      [ "$#" -ge 2 ] || { echo "accept_s2: --real needs <provider/model>" >&2; exit 1; }
      REAL=1
      REAL_MODEL=$2
      shift
      ;;
    --runs)
      [ "$#" -ge 2 ] || { echo "accept_s2: --runs needs <N>" >&2; exit 1; }
      RUNS=$2
      shift
      ;;
    *)
      echo "accept_s2: unknown argument: $1" >&2
      exit 1
      ;;
  esac
  shift
done
case "$RUNS" in
  ''|*[!0-9]*) echo "accept_s2: --runs must be a positive integer" >&2; exit 1 ;;
esac
RUNS=$((RUNS + 0))
[ "$EXTENDED" -eq 0 ] || [ "$REAL" -eq 1 ] || { echo "accept_s2: --extended needs --real" >&2; exit 1; }
[ "$JOURNEYS" -eq 0 ] || [ "$REAL" -eq 1 ] || { echo "accept_s2: --journeys needs --real" >&2; exit 1; }
[ "$JOURNEYS" -eq 0 ] || [ "${ACCEPT_JOURNEYS:-0}" = 1 ] || { echo "accept_s2: --journeys plants containers in Docker, some of them broken on purpose: set ACCEPT_JOURNEYS=1 as well, on a disposable machine" >&2; exit 1; }
[ "$JOURNEYS" -eq 0 ] || [ "$EXTENDED" -eq 0 ] || { echo "accept_s2: --journeys runs instead of the regression scenarios; --extended adds to those" >&2; exit 1; }
[ "$DOCUMENTS" -eq 0 ] || [ "$REAL" -eq 1 ] || { echo "accept_s2: --documents needs --real" >&2; exit 1; }
[ "$DOCUMENTS" -eq 0 ] || [ "$((JOURNEYS + EXTENDED))" -eq 0 ] || { echo "accept_s2: --documents runs alone, without --journeys or --extended" >&2; exit 1; }
[ "$REAL_SCREEN" -eq 0 ] || [ "$JOURNEYS" -eq 1 ] || { echo "accept_s2: --journey-templates and --house-rule need --journeys" >&2; exit 1; }
[ -z "$SKILL_ADDENDUM" ] || [ "$REAL_SCREEN" -eq 1 ] || { echo "accept_s2: --skill-addendum needs --journey-templates or --house-rule" >&2; exit 1; }
[ -z "$SKILL_ADDENDUM" ] || [ -s "$SKILL_ADDENDUM" ] || { echo "accept_s2: no addendum at $SKILL_ADDENDUM" >&2; exit 1; }
if [ "$REAL_SCREEN" -eq 1 ]; then
  screen_prompts="patrol images logs"
  [ "$HOUSE_RULE" -eq 0 ] || screen_prompts=patrol
  for t in $screen_prompts; do
    [ -s "$JOURNEY_TEMPLATES/$t.txt" ] || { echo "accept_s2: no template $JOURNEY_TEMPLATES/$t.txt" >&2; exit 1; }
  done
fi
# Every run of the house rule has a mark and a workspace of its own.
[ "$HOUSE_RULE" -eq 0 ] || [ "$RUNS" -eq 1 ] || { echo "accept_s2: --house-rule makes one run at a time: --runs 1" >&2; exit 1; }
[ "$RUNS" -gt 0 ] || { echo "accept_s2: --runs must be a positive integer" >&2; exit 1; }

if [ ! -f "./docker-compose.yml" ]; then
  echo "accept_s2: run this from the checkout root (where docker-compose.yml lives)" >&2
  exit 1
fi
if [ ! -f "./.env" ]; then
  echo "accept_s2: ./.env not found next to docker-compose.yml — see .env.example" >&2
  exit 1
fi

set -a
. ./.env
set +a

if [ -z "${NEXTTIME_DATA:-}" ] || [ -z "${KERNEL_BIND_ADDR:-}" ]; then
  echo "accept_s2: .env must set NEXTTIME_DATA and KERNEL_BIND_ADDR" >&2
  exit 1
fi

. "$(dirname "$0")/lib/accept-common.sh"
# S11 GO7a: goal scenarios S1, S2, S4–S17 (S13: the goal planner of GO9a/GO9b; S14: files
# between a goal's steps, GO14; S15: a quality goal judged by an independent review, GO18;
# S16: the deliverable a plan declares, A3; S17: a checkpoint a person answers, GO19a; RS3: an
# achieved goal its requester refutes afterwards;
# goal_scenarios_step, after step 9; S12 and S2 only with ACCEPT_DISRUPTIVE=1), the cleanup of
# every goal they start, of the grants S9 gives bob and of the row locks, held turns and killed
# service S12, S8 and S2 may leave, and with --real keeping their test ledger out of the published
# manifest — see that file's own header comment.
. "$(dirname "$0")/lib/accept-s2-goals.sh"
# Goal journeys followed to their end and checked against Docker itself (journey_scenarios_step,
# after the goal scenarios), and the containers they plant — see that file's own header comment.
. "$(dirname "$0")/lib/accept-s2-journeys.sh"
# The patrol where a rule of the house says which stopped containers are in order: its scenario on the
# fake path (journey_house_rule_fake, among the journeys) and its world with --real --house-rule —
# see that file's own header comment.
. "$(dirname "$0")/lib/accept-s2-house-rule.sh"
# S11 AA4d: a platform administrator's admin agent, real pi in its admin container, proposes once
# (admin_agent_step, after step 9; only while the kernel has ADMIN_AGENT_ENABLED on) and its
# cleanup (admin_agent_cleanup) — see that file's own header comment.
. "$(dirname "$0")/lib/accept-s2-admin-agent.sh"
# S11 AA5c: in that scenario's trial workspace, the admin agent connects the test ticket system,
# drafts a ticket Worker and tries it once, the script playing the person in between
# (admin_agent_tickets_step, right after admin_agent_step) and its cleanup
# (admin_agent_tickets_cleanup) — see that file's own header comment.
. "$(dirname "$0")/lib/accept-s2-admin-agent-tickets.sh"
# S11 AA5d-4: what that journey applied to the target, exported as a pack, put in config/packs/ and
# installed in a third workspace (admin_agent_pack_step, right after admin_agent_tickets_step) and
# its cleanup (admin_agent_pack_cleanup) — see that file's own header comment.
. "$(dirname "$0")/lib/accept-s2-admin-agent-pack.sh"
# Legacy 1180: one person sends in three Chats at once, with the entry agent (several_chats_step,
# right after step 9) and with the admin agent (admin_several_chats_step, after its other
# scenarios): the later ones wait and each is answered — see that file's own header comment.
. "$(dirname "$0")/lib/accept-s2-several-chats.sh"
# S11 C-006 TR3: a scheduled task (Trigger) made from a Procedure published here, its one time
# coming while the stack runs, its goal run to its end with nobody calling anything
# (trigger_scenario_step, before the goal scenarios; only while the platform has scheduled tasks
# on, or with ACCEPT_TRIGGERS=1) and its cleanup (trigger_cleanup) — see that file's own header
# comment.
. "$(dirname "$0")/lib/accept-s2-triggers.sh"

# Legacy 1193: a conversation compacted in the middle of a Turn (compaction_step, on the fake path and
# with --real, only with ACCEPT_COMPACTION=1) and its cleanup (compaction_cleanup).
. "$(dirname "$0")/lib/accept-s2-compaction.sh"
# S11 C-005 AT3: a picture in a chat message reaches the model beside its prompt, and one for a model
# that cannot see it is refused at the upload (image_scenario_step, first on the fake path;
# real_image_step with --real; only while the platform has attachments and images on, or with
# ACCEPT_ATTACHMENTS=1) and its cleanup (image_cleanup) — see that file's own header comment.
. "$(dirname "$0")/lib/accept-s2-images.sh"
# S11 C-005 AT4e: the attachment parser as deployed reads a PDF sent in a chat message
# (doc_scenario_step, right after the image scenario on the fake path; real_doc_step with --real;
# past the first one's read-only container check only while the platform has attachments and
# documents on, or with ACCEPT_ATTACHMENTS=1) and its cleanup (doc_cleanup) — see that file's own
# header comment.
. "$(dirname "$0")/lib/accept-s2-documents.sh"
# --real only: a goal proposed from chat (#829), evaluation trials (#822) and one draft evaluation
# (#833) under the real model — see that file's own header comment.
. "$(dirname "$0")/lib/accept-s2-real-goal-eval.sh"
# --real --journeys only: those journeys under the real model, from the prompt a person sends to the
# requester's word (real_journeys_step, instead of the regression scenarios) — see that file's own
# header comment.
. "$(dirname "$0")/lib/accept-s2-real-journeys.sh"
# --real --journeys --journey-templates only: the three read-only journeys from other prompts, with
# the installed Skill or an extended one, counted and not judged — see that file's own header comment.
. "$(dirname "$0")/lib/accept-s2-skill-screen.sh"
# --real only: the admin agent ticket journey (AA5 plan §5.8) under the real model, once — see that
# file's own header comment.
. "$(dirname "$0")/lib/accept-s2-real-admin-agent.sh"
# --real only: a chat goes on after its history broke (legacy 1191, real_reask_step), once — see
# that file's own header comment.
. "$(dirname "$0")/lib/accept-s2-real-reask.sh"
# The throwaway container the docker gate restarts (S2.12 step 2), in a compose project of its own,
# and that project on the gate's list (legacy 1153) — see that file's own header comment.
. "$(dirname "$0")/lib/restart-target.sh"
require_driver

# `set -u` is active from the top of this script — pre-set every variable cleanup_step reads so
# it is always safe to call from the EXIT trap below, even when preflight_step itself is what
# failed and bootstrap_step (which normally assigns these) never ran.
WORKSPACE_ID=""
ALICE_PRINCIPAL_ID=""
BOB_PRINCIPAL_ID=""
GOAL_ID=""
CLEANUP_DONE=0

# leftover 76: cleanup_step (defined below) used to run only on the two explicit success paths at
# the bottom of this script (fake and --real mode) — a `fail()` anywhere in between (`fail()` is
# `exit 1`) skipped it entirely and left every accept-s2-* fixture/gate container running. Routing
# every exit through this one wrapper, registered on EXIT *and* on the signals that would
# otherwise bypass EXIT-trap-less shells outright (a dropped ssh session, the documented way to
# run this script), makes cleanup_step run exactly once on every exit path — success, `fail()`, or
# a signal — instead of only the two success paths. `CLEANUP_DONE` guards against running it twice
# when a signal's own `exit 130` re-enters this same trap. `cleanup_step`'s definition (below, well
# before the "Run" section that actually calls any step) is registered with the shell long before
# this trap can ever fire, so referencing it here by name is safe even though its body sits later
# in the file — the same forward-reference the existing accept_provider_restore trap already relies
# on (that one's defined in the sourced lib, so this was never in question for it).
# Signals are ignored from here on (as restore.sh's handler_mode does): with the terminal gone the
# cleanup's first `echo` raises SIGPIPE, and that alone used to end it there — the containers left
# running, and the restart target's project left on the docker gate's list.
on_exit() {
  rc=$?
  trap '' INT TERM HUP PIPE
  if [ "$CLEANUP_DONE" -eq 0 ]; then
    CLEANUP_DONE=1
    cleanup_step
  fi
  # A restore that did not finish is P1: a FAIL line and a non-zero exit, so a rehearsal that
  # counts only those sees it (review #488 on #862).
  if [ "$REAL" -eq 0 ] && ! accept_provider_restore; then
    printf 'FAIL %s %s\n' restore-provider "restoring the production provider did not finish — see the 'accept: P1' line above (docs/runbooks/accept-s1.md §1)" >&2
    [ "$rc" -ne 0 ] || rc=1
  fi
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP PIPE

if [ "$REAL" -eq 0 ]; then
  accept_provider_up || fail "preflight-fake-provider" "could not switch the stack to the fake provider (deploy/accept/docker-compose.fake.yml)"
  pass "preflight-fake-provider" "llm-proxy / worker-supervisor / fake-llm / kernel recreated on deploy/accept/docker-compose.fake.yml; production provider config untouched"
else
  # W7 real-model mode: the stack stays on whatever provider is deployed; every entry agent and
  # Worker this script creates is pinned to $REAL_MODEL (must be one of that provider's
  # models.json ids). No fake-llm, no override, nothing to restore.
  ACCEPT_S2_MODEL=$REAL_MODEL
  export ACCEPT_S2_MODEL
  pass "preflight-real-provider" "real provider left as deployed; entry agent and ops-runner pinned to model=$REAL_MODEL, runs=$RUNS per scenario"
fi

# `/resident/*` is gated on the internal-plane token (F6/PR #78, same as accept_s1.sh's own
# resident_status/resident_stop) — the kernel container has its own credential for
# worker-supervisor at /run/secrets/internal_token_worker_supervisor (R-03), so every call below
# sends it as a Bearer. Bug fix in passing
# (STATUS.md leftover "验收残留自动清理"): this function used to send no Authorization header at
# all, so every call here always 401'd and never actually stopped anything — both the "defensive:
# force a fresh Handle" call sites below (step2_docker_restart/real_docker_restart_run, where a
# stale-Handle rerun was silently unguarded) and cleanup_step's own end-of-run stop silently
# no-op'd, leaving alice/bob's entry containers running (not merely stopped) after every S2 run.
resident_stop() {
  docker compose run --rm --no-deps -T kernel node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token_worker_supervisor', 'utf8').trim();
fetch('http://worker-supervisor:8081/resident/stop', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
  body: JSON.stringify({ principalId: '$1' }),
}).then((r) => console.log('STATUS=' + r.status));
" </dev/null 2>&1
}

# POST /resident/reclaim <principalId> — same call, one route over: force-removes the container
# (not just stops it) and its `${NEXTTIME_DATA}/workspaces/<principalId>` data directory. Used only
# by cleanup_step below (end of run) — step2_docker_restart/real_docker_restart_run's own
# "defensive: force a fresh Handle" calls stay on resident_stop, since they need the container
# gone-but-respawnable for the *same* principal later in this same run, not permanently reclaimed.
resident_reclaim() {
  docker compose run --rm --no-deps -T kernel node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token_worker_supervisor', 'utf8').trim();
fetch('http://worker-supervisor:8081/resident/reclaim', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
  body: JSON.stringify({ principalId: '$1' }),
}).then((r) => console.log('STATUS=' + r.status));
" </dev/null 2>&1
}

# --------------------------------------------------------------------------------------------
# Steps
# --------------------------------------------------------------------------------------------

preflight_step() {
  required_services="postgres kernel caddy llm-proxy egress-proxy worker-supervisor agent-host fake-llm gatekeeper-docker"
  [ "$REAL" -eq 1 ] && required_services="postgres kernel caddy llm-proxy egress-proxy worker-supervisor agent-host gatekeeper-docker"
  running=$(docker compose --profile test ps --status running --services 2>/dev/null)
  if [ -z "$running" ]; then
    fail "preflight-services" "docker compose --profile test ps returned nothing — is the stack up? (docker compose --profile test up -d && docker compose up -d gatekeeper-docker)"
  fi
  missing=""
  for s in $required_services; do
    if ! printf '%s\n' "$running" | grep -qx "$s"; then
      missing="$missing $s"
    fi
  done
  if [ -n "$missing" ]; then
    fail "preflight-services" "not running:$missing"
  fi
  pass "preflight-services" "running: $required_services"

  migrate_out=$(docker compose run --rm --no-deps -T kernel node dist/cli/migrate.js --dry-run </dev/null 2>&1)
  migrate_rc=$?
  if [ "$migrate_rc" -ne 0 ]; then
    fail "preflight-migrations" "migrate --dry-run exited $migrate_rc: $(printf '%s' "$migrate_out" | tail -5)"
  fi
  case "$migrate_out" in
    *"nothing pending"*) pass "preflight-migrations" "up to date" ;;
    *) fail "preflight-migrations" "pending migrations reported: $(printf '%s' "$migrate_out" | tail -10)" ;;
  esac

  if ! docker image inspect nexttime-ai-worker-runtime >/dev/null 2>&1; then
    fail "preflight-worker-runtime-image" "nexttime-ai-worker-runtime image not built — run: docker compose --profile build-only build worker-runtime"
  fi
  pass "preflight-worker-runtime-image" "nexttime-ai-worker-runtime present"

  # The three bare fixtures are built here: base image + COPY, and the sshd one also `apk add`s
  # openssh-server — so a build without that cached layer (a new host, a pruned build cache)
  # still reaches the Alpine CDN, the egress legacy 137 leaves. The two gates are the
  # gatekeeper-base image the release itself ships as gate-host — same Dockerfile, same context,
  # no build args — so they are that image under their own compose names, never a host source
  # build of it: that needs npm egress at release time (legacy 137, lib/accept-common.sh) and
  # would accept unverified host-built gate code instead of the release's.
  build_out=$(docker compose --profile accept-s2 build accept-s2-sshd accept-s2-openapi accept-s2-mcp 2>&1)
  build_rc=$?
  if [ "$build_rc" -ne 0 ]; then
    fail "preflight-accept-s2-build" "docker compose --profile accept-s2 build failed: $(printf '%s' "$build_out" | tail -20)"
  fi
  pass "preflight-accept-s2-build" "accept-s2 fixture images built (sshd, openapi, mcp)"

  gate_image=$(compose_image_of gate-host) ||
    fail "preflight-accept-s2-gate-image" "cannot resolve the local image name of gate-host (docker compose config --images)"
  image_out=$(release_image_check "$gate_image")
  case $? in
    0) : ;;
    2) fail "preflight-accept-s2-gate-image" "$image_out — install this release's images first: sh scripts/pull-images.sh <tag> gate-host (or sh scripts/build-images.sh gate-host)" ;;
    *) fail "preflight-accept-s2-gate-image" "$image_out" ;;
  esac
  for g in accept-s2-ssh-gate accept-s2-http-gate accept-s2-tickets-gate; do
    g_image=$(compose_image_of "$g" --profile accept-s2) ||
      fail "preflight-accept-s2-gate-image" "cannot resolve the local image name of $g (docker compose --profile accept-s2 config --images)"
    docker tag "$gate_image" "$g_image" ||
      fail "preflight-accept-s2-gate-image" "docker tag $gate_image $g_image failed"
  done
  pass "preflight-accept-s2-gate-image" "accept-s2-ssh-gate / accept-s2-http-gate / accept-s2-tickets-gate run $image_out"
}

bootstrap_step() {
  ts=$(date +%s)
  ws_name="accept-s2-$ts"

  # --entry-model pins alice's entry agent to the fake provider (config/llm-providers.fake.example.yaml
  # `fake/fake-echo`): without it the seeded entry WorkerDefinition has no `model` and the runtime
  # falls back to the host's default provider — on the first host run that was the real DeepSeek,
  # fake-llm never saw a request and every chat reply came back empty.
  out=$(docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js create-workspace --name "$ws_name" --owner alice --entry-model "${ACCEPT_S2_MODEL:-fake/fake-echo}" --purpose ephemeral --ttl 7d </dev/null 2>&1)
  rc=$?
  if [ "$rc" -ne 0 ]; then
    fail "bootstrap-workspace" "create-workspace exited $rc: $(printf '%s' "$out" | tail -5)"
  fi
  WORKSPACE_ID=$(printf '%s\n' "$out" | sed -n 's/^workspace created: //p')
  ALICE_PRINCIPAL_ID=$(printf '%s\n' "$out" | sed -n 's/^owner principal:   //p')
  ALICE_KEY=$(printf '%s\n' "$out" | awk '/^API key/{getline; print; exit}')
  if [ -z "$WORKSPACE_ID" ] || [ -z "$ALICE_PRINCIPAL_ID" ] || [ -z "$ALICE_KEY" ]; then
    fail "bootstrap-workspace" "could not parse create-workspace output: $(printf '%s' "$out" | tail -10)"
  fi
  pass "bootstrap-workspace" "workspace=$WORKSPACE_ID alice=$ALICE_PRINCIPAL_ID key=$(redact "$ALICE_KEY")"

  out=$(docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js add-principal --workspace "$WORKSPACE_ID" --name bob --role member </dev/null 2>&1)
  rc=$?
  if [ "$rc" -ne 0 ]; then
    fail "bootstrap-bob" "add-principal exited $rc: $(printf '%s' "$out" | tail -5)"
  fi
  BOB_PRINCIPAL_ID=$(printf '%s\n' "$out" | sed -n 's/^principal created: //p')
  BOB_KEY=$(printf '%s\n' "$out" | awk '/^API key/{getline; print; exit}')
  if [ -z "$BOB_PRINCIPAL_ID" ] || [ -z "$BOB_KEY" ]; then
    fail "bootstrap-bob" "could not parse add-principal output: $(printf '%s' "$out" | tail -10)"
  fi
  pass "bootstrap-bob" "bob=$BOB_PRINCIPAL_ID (member) key=$(redact "$BOB_KEY")"
}

# Generates the SSH keypair and the http gate's ConnectedAccount store key into
# ${NEXTTIME_DATA}/accept-s2/ (never inside the repo checkout — see this file's "Confidentiality"
# header comment), and the openapi fixture's bearer token, all via one-shot containers (the host
# may have neither ssh-keygen nor node — same reasoning as accept_s1.sh's own use of the kernel
# image for everything node-shaped).
fixtures_secrets_step() {
  mkdir -p "${NEXTTIME_DATA}/accept-s2/ssh" "${NEXTTIME_DATA}/accept-s2/ssh-gate" "${NEXTTIME_DATA}/accept-s2/http-gate"
  # Non-root gate/sshd containers (uid 10001, alpine sshd's own users) need write access; these
  # are throwaway acceptance-test directories, not production secrets storage.
  chmod 777 "${NEXTTIME_DATA}/accept-s2/ssh" "${NEXTTIME_DATA}/accept-s2/ssh-gate" "${NEXTTIME_DATA}/accept-s2/http-gate"

  if [ ! -f "${NEXTTIME_DATA}/accept-s2/ssh/id_ed25519" ]; then
    out=$(docker compose --profile accept-s2 run --rm --no-deps -T --entrypoint sh \
      -v "${NEXTTIME_DATA}/accept-s2/ssh:/out" accept-s2-ssh-gate \
      -c "ssh-keygen -t ed25519 -N '' -f /out/id_ed25519 -q && echo KEYGEN_OK" </dev/null 2>&1)
    case "$out" in
      *KEYGEN_OK*) : ;;
      *) fail "fixtures-ssh-keygen" "ssh-keygen failed: $out" ;;
    esac
  fi
  if [ ! -f "${NEXTTIME_DATA}/accept-s2/ssh/id_ed25519.pub" ]; then
    fail "fixtures-ssh-keygen" "id_ed25519.pub was not produced"
  fi
  pass "fixtures-ssh-keygen" "keypair generated into \${NEXTTIME_DATA}/accept-s2/ssh/"

  if [ ! -f "${NEXTTIME_DATA}/accept-s2/http-gate/store.key" ]; then
    out=$(docker compose --profile accept-s2 run --rm --no-deps -T --entrypoint node accept-s2-http-gate \
      -e "require('fs').mkdirSync('/data/gate',{recursive:true});require('fs').writeFileSync('/data/gate/store.key', require('crypto').randomBytes(32));console.log('STOREKEY_OK')" \
      </dev/null 2>&1)
    case "$out" in
      *STOREKEY_OK*) : ;;
      *) fail "fixtures-store-key" "store.key generation failed: $out" ;;
    esac
  fi
  pass "fixtures-store-key" "ConnectedAccount store key generated into \${NEXTTIME_DATA}/accept-s2/http-gate/"

  # Two tokens, one per line: the fixture's own (every self-connected gate's credential, and the
  # ticket system's trial one) and, S11 AA5c, the ticket system's production one — the credential
  # the platform administrator enters for the gate-host instance the admin agent's proposal
  # creates (scripts/lib/accept-s2-admin-agent-tickets.sh), so a ticket says which one opened it.
  out=$(docker compose --profile accept-s2 run --rm --no-deps -T --entrypoint node accept-s2-http-gate \
    -e "const c=require('crypto');console.log(c.randomBytes(20).toString('hex'));console.log(c.randomBytes(20).toString('hex'))" </dev/null 2>&1)
  ACCEPT_S2_API_TOKEN=$(printf '%s\n' "$out" | tail -2 | head -1 | tr -dc 'a-f0-9')
  ACCEPT_S2_TICKETS_PROD_TOKEN=$(printf '%s\n' "$out" | tail -1 | tr -dc 'a-f0-9')
  if [ ${#ACCEPT_S2_API_TOKEN} -ne 40 ] || [ ${#ACCEPT_S2_TICKETS_PROD_TOKEN} -ne 40 ] ||
    [ "$ACCEPT_S2_API_TOKEN" = "$ACCEPT_S2_TICKETS_PROD_TOKEN" ]; then
    # Not $out: one of its lines may be a good token.
    fail "fixtures-api-token" "could not generate two distinct 40-hex bearer tokens (got ${#ACCEPT_S2_API_TOKEN} and ${#ACCEPT_S2_TICKETS_PROD_TOKEN} hex characters; $(printf '%s\n' "$out" | wc -l) output line(s))"
  fi
  export ACCEPT_S2_API_TOKEN ACCEPT_S2_TICKETS_PROD_TOKEN
  pass "fixtures-api-token" "bearer tokens generated: $(redact "$ACCEPT_S2_API_TOKEN") and the ticket system's production one $(redact "$ACCEPT_S2_TICKETS_PROD_TOKEN")"
}

fixtures_up_step() {
  up_out=$(docker compose --profile accept-s2 up -d accept-s2-sshd accept-s2-openapi 2>&1)
  up_rc=$?
  if [ "$up_rc" -ne 0 ]; then
    fail "fixtures-up" "docker compose up failed: $(printf '%s' "$up_out" | tail -20)"
  fi
  pass "fixtures-up" "accept-s2-sshd, accept-s2-openapi up"

  # R-01: each gate holds its own connection secret before it starts — and before
  # create_connection first calls it (connections_step passes the same secret). The fixtures live
  # on the platform's `control` network under bare compose names, which the kernel's owner-supplied-
  # URL predicate (R-27) refuses — except the fixed acceptance list docker-compose.yml gives the
  # kernel (NEXTTIME_CONNECTION_FIXTURE_HOSTS), so no kernel restart is needed.
  SSH_GATE_SECRET=$(mint_gate_secret "$ALICE_KEY" "fixtures-gate-secrets")
  HTTP_GATE_SECRET=$(mint_gate_secret "$ALICE_KEY" "fixtures-gate-secrets")
  # (`fail` inside the command substitution only ends that subshell — check the result here.)
  [ -n "$SSH_GATE_SECRET" ] && [ -n "$HTTP_GATE_SECRET" ] || fail "fixtures-gate-secrets" "mint_connection_secret returned no secret"
  SSH_GATE_TOKEN_FILE="${NEXTTIME_DATA}/accept-s2/ssh-gate/kernel.token"
  HTTP_GATE_TOKEN_FILE="${NEXTTIME_DATA}/accept-s2/http-gate/kernel.token"
  write_gate_secret "$SSH_GATE_SECRET" "$SSH_GATE_TOKEN_FILE" || fail "fixtures-gate-secrets" "could not write $SSH_GATE_TOKEN_FILE"
  write_gate_secret "$HTTP_GATE_SECRET" "$HTTP_GATE_TOKEN_FILE" || fail "fixtures-gate-secrets" "could not write $HTTP_GATE_TOKEN_FILE"
  pass "fixtures-gate-secrets" "ssh/http gates' own connection secrets minted: $(redact "$SSH_GATE_SECRET"), $(redact "$HTTP_GATE_SECRET")"

  # --force-recreate: a gate left running by an earlier --keep run read an older token at start.
  up_out=$(docker compose --profile accept-s2 up -d --force-recreate accept-s2-ssh-gate accept-s2-http-gate 2>&1)
  up_rc=$?
  if [ "$up_rc" -ne 0 ]; then
    fail "fixtures-gates-up" "docker compose up failed: $(printf '%s' "$up_out" | tail -20)"
  fi

  if ! wait_for_gate_health "http://accept-s2-ssh-gate:8090" "$SSH_GATE_TOKEN_FILE"; then
    fail "fixtures-gates-up" "accept-s2-ssh-gate /gate/health never came back ok — docker compose logs accept-s2-ssh-gate"
  fi
  if ! wait_for_gate_health "http://accept-s2-http-gate:8090" "$HTTP_GATE_TOKEN_FILE"; then
    fail "fixtures-gates-up" "accept-s2-http-gate /gate/health never came back ok — docker compose logs accept-s2-http-gate"
  fi
  # D-01's other half: the platform gate token is refused by a self-connected gate.
  case "$(run_driver gate-health "http://accept-s2-ssh-gate:8090")" in
    *OK=true*) fail "fixtures-gates-up" "accept-s2-ssh-gate accepted the platform gate token — a self-connected gate must hold only its own connection secret" ;;
  esac
  pass "fixtures-gates-up" "accept-s2-ssh-gate, accept-s2-http-gate healthy on their own connection secrets; the platform gate token is refused"

  restart_target_up || fail "fixtures-restart-target" "$RESTART_TARGET_ERROR"
  pass "fixtures-restart-target" "restart target container id=$RESTART_TARGET_ID, in compose project $RESTART_TARGET_PROJECT"
}

# S2.12 deliverable 1 + the S2.13 acceptance sentence folded into this task ("find_operations
# ('stock') hits after connecting the fake OpenAPI; unpublished manifests are invisible").
# Connects: (a) the ssh-kind gate onto the sshd fixture, credentialKind='shared' (identity file
# already configured out-of-band via the compose volume — S2.5's docker/ragflow precedent);
# (b) the http-kind gate onto the openapi fixture, credentialKind='connected_account' (the bearer
# token goes straight to the gate's own ConnectedAccount store, never through the kernel);
# (c) the already-deployed gatekeeper-docker service, needed by step 2 below — since STATUS
# leftover 36 (S5.5) through the P-B1 catalog path (`enable_gate_instance`, see the docker block
# below), no longer by `create_connection` to its address. (a) and (b) via the S2.13 capability
# flow (request_connection -> create_connection -> publish_manifest -> connect_gatekeeper); since
# P0b both capabilities land their Gatekeeper through the one landing path (the operator-only
# register-gatekeeper subcommand is gone) — landing_step below checks what that path recorded.
connections_step() {
  # --- ssh ---
  out=$(cap "$ALICE_KEY" request_connection "{\"kind\":\"ssh\",\"target\":\"accept_s2_ssh\"}" "d.result.id")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-ssh-request" "request_connection(ssh) HTTP $status: $(parse_kv "$out" BODY)"
  CR_ID_SSH=$(parse_kv "$out" EXTRACTED)
  [ -n "$CR_ID_SSH" ] || fail "connect-ssh-request" "no connectionRequestId in response: $(parse_kv "$out" BODY)"
  pass "connect-ssh-request" "connectionRequestId=$CR_ID_SSH"

  out=$(cap "$ALICE_KEY" create_connection \
    "{\"connectionRequestId\":\"$CR_ID_SSH\",\"kind\":\"ssh\",\"target\":\"accept_s2_ssh\",\"endpoint\":\"http://accept-s2-ssh-gate:8090\",\"connectionSecret\":\"$SSH_GATE_SECRET\",\"credentialKind\":\"shared\"}" \
    "d.result.gatekeeperId")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-ssh-create" "create_connection(ssh) HTTP $status: $(parse_kv "$out" BODY)"
  GATEKEEPER_ID_SSH=$(parse_kv "$out" EXTRACTED)
  [ -n "$GATEKEEPER_ID_SSH" ] || fail "connect-ssh-create" "no gatekeeperId in response: $(parse_kv "$out" BODY)"
  pass "connect-ssh-create" "gatekeeperId=$GATEKEEPER_ID_SSH"

  out=$(publish_manifest_as_read "$ALICE_KEY" "$GATEKEEPER_ID_SSH")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-ssh-publish" "publish_manifest(ssh) HTTP $status: $(parse_kv "$out" BODY)"
  pass "connect-ssh-publish" "ssh manifest published"

  out=$(cap "$ALICE_KEY" connect_gatekeeper "{\"gatekeeperId\":\"$GATEKEEPER_ID_SSH\",\"principalId\":\"$ALICE_PRINCIPAL_ID\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-ssh-grant" "connect_gatekeeper(ssh) HTTP $status: $(parse_kv "$out" BODY)"
  pass "connect-ssh-grant" "ssh gatekeeper granted to alice"

  # --- http (test OpenAPI service) ---
  out=$(cap "$ALICE_KEY" request_connection "{\"kind\":\"http\",\"target\":\"accept_s2_api\"}" "d.result.id")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-http-request" "request_connection(http) HTTP $status: $(parse_kv "$out" BODY)"
  CR_ID_HTTP=$(parse_kv "$out" EXTRACTED)
  [ -n "$CR_ID_HTTP" ] || fail "connect-http-request" "no connectionRequestId in response: $(parse_kv "$out" BODY)"
  pass "connect-http-request" "connectionRequestId=$CR_ID_HTTP"

  out=$(cap "$ALICE_KEY" create_connection \
    "{\"connectionRequestId\":\"$CR_ID_HTTP\",\"kind\":\"http\",\"target\":\"accept_s2_api\",\"endpoint\":\"http://accept-s2-http-gate:8090\",\"connectionSecret\":\"$HTTP_GATE_SECRET\",\"credentials\":{\"token\":\"$ACCEPT_S2_API_TOKEN\"},\"credentialKind\":\"connected_account\",\"manifestSource\":\"http://accept-s2-openapi:8080/openapi.json\"}" \
    "d.result.gatekeeperId")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-http-create" "create_connection(http) HTTP $status: $(parse_kv "$out" BODY)"
  GATEKEEPER_ID_HTTP=$(parse_kv "$out" EXTRACTED)
  [ -n "$GATEKEEPER_ID_HTTP" ] || fail "connect-http-create" "no gatekeeperId in response: $(parse_kv "$out" BODY)"
  pass "connect-http-create" "gatekeeperId=$GATEKEEPER_ID_HTTP (imported from manifestSource OpenAPI doc)"

  # S2.13 acceptance sentence, pre-publish half: a freshly-imported draft manifest must not be
  # visible to find_operations yet (I16/I17).
  out=$(cap "$ALICE_KEY" find_operations "{\"need\":\"stock\"}" "d.result.items.length")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "s213-find-operations-pre-publish" "find_operations HTTP $status: $(parse_kv "$out" BODY)"
  pre_count=$(parse_kv "$out" EXTRACTED)
  [ "$pre_count" = "0" ] || fail "s213-find-operations-pre-publish" "find_operations('stock') returned $pre_count results before publish_manifest — draft manifest is visible (I16/I17 violation)"
  pass "s213-find-operations-pre-publish" "find_operations('stock') misses before publish_manifest, as required"

  # S11 GO7a (review #488 on #806): with --real the fixture's test ledger, which only the fake
  # path's goal scenarios use, is discarded before publishing so no real model is offered it.
  [ "$REAL" -eq 0 ] || goal_ledger_discard_real
  out=$(publish_manifest_as_read "$ALICE_KEY" "$GATEKEEPER_ID_HTTP")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-http-publish" "publish_manifest(http) HTTP $status: $(parse_kv "$out" BODY)"
  pass "connect-http-publish" "http manifest published"
  [ "$REAL" -eq 0 ] || goal_ledger_withheld_check_real

  out=$(cap "$ALICE_KEY" find_operations "{\"need\":\"stock\"}" "d.result.items.length")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "s213-find-operations-post-publish" "find_operations HTTP $status: $(parse_kv "$out" BODY)"
  post_count=$(parse_kv "$out" EXTRACTED)
  [ "$post_count" != "0" ] && [ -n "$post_count" ] || fail "s213-find-operations-post-publish" "find_operations('stock') returned 0 results after publish_manifest"
  pass "s213-find-operations-post-publish" "find_operations('stock') hits after publish_manifest ($post_count result(s))"

  out=$(cap "$ALICE_KEY" connect_gatekeeper "{\"gatekeeperId\":\"$GATEKEEPER_ID_HTTP\",\"principalId\":\"$ALICE_PRINCIPAL_ID\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-http-grant" "connect_gatekeeper(http) HTTP $status: $(parse_kv "$out" BODY)"
  pass "connect-http-grant" "http gatekeeper granted to alice"

  # S2.13 acceptance: "内核数据库任何表中不存在凭证明文" — the bearer token must appear nowhere in any
  # kernel DB table (audit_records payload, objects, connection_requests, ...).
  token_rows_in_kernel_db "$ACCEPT_S2_API_TOKEN" || fail "s213-no-token-leak" "$TOKEN_ROWS_ERROR"
  [ "$TOKEN_ROWS" = "0" ] || fail "s213-no-token-leak" "bearer token string found in $TOKEN_ROWS row(s) across kernel DB tables"
  pass "s213-no-token-leak" "bearer token appears in 0 rows across all $TOKEN_ROWS_TABLES public tables"

  # --- docker (already-deployed gatekeeper-docker; docs/runbooks/host-gatekeepers.md §10) ---
  # STATUS leftover 36 (S5.5): gatekeeper-docker announces itself to the platform catalog (P-B1,
  # `gate_instances`), and a workspace may no longer `create_connection` to a catalog address —
  # the kernel calls every gate with one shared gate token, so a self-connected copy would escape
  # the catalog's deny list / trust / enabled state. First assert the guard itself (the old
  # self-connect is now 400 `endpoint_is_platform_gate`, nothing contacted), then take the
  # catalog path: the administrator enables the instance, the owner enables it in the workspace
  # (`enable_gate_instance` also publishes its Operations — no `publish_manifest`). This script
  # has no administrator login, so the administrator's one click is the SQL below (same way this
  # file's own leak check and CI's e2e seeding talk to Postgres), and only ever `discovered` →
  # `enabled`: a `disabled` instance or a non-preset connector is an administrator's decision this
  # script respects by failing loudly instead of overriding it.
  out=$(cap "$ALICE_KEY" create_connection \
    "{\"kind\":\"cli\",\"target\":\"docker\",\"endpoint\":\"http://gatekeeper-docker:8083\",\"credentialKind\":\"shared\"}" \
    "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "400" ] || fail "connect-docker-guard" "create_connection to the catalog gate's address must be refused (400), got HTTP $status: $(parse_kv "$out" BODY)"
  case "$(parse_kv "$out" BODY)" in
    *endpoint_is_platform_gate*) pass "connect-docker-guard" "self-connect to http://gatekeeper-docker:8083 refused with endpoint_is_platform_gate" ;;
    *) fail "connect-docker-guard" "400 but not endpoint_is_platform_gate: $(parse_kv "$out" BODY)" ;;
  esac

  docker_gate_status=$(psql_ws "select status from gate_instances where gate_id='gatekeeper-docker'")
  case "$docker_gate_status" in
    enabled) pass "connect-docker-platform-enable" "gate instance gatekeeper-docker already enabled by the administrator" ;;
    discovered)
      psql_ws "update gate_instances set status='enabled', updated_at=now() where gate_id='gatekeeper-docker' and status='discovered'" >/dev/null
      pass "connect-docker-platform-enable" "gate instance gatekeeper-docker: discovered -> enabled (administrator step done as SQL)" ;;
    "") fail "connect-docker-platform-enable" "gatekeeper-docker has not announced itself to the kernel (no gate_instances row) — is the gatekeeper-docker service up with internal_gate_to_kernel mounted?" ;;
    *) fail "connect-docker-platform-enable" "gate instance gatekeeper-docker is '$docker_gate_status' — an administrator's decision; re-enable it on the integrations page before running S2" ;;
  esac
  docker_connector_mode=$(psql_ws "select mode from connectors where name='docker'")
  [ "$docker_connector_mode" = "platform_preset" ] || fail "connect-docker-platform-enable" "connector 'docker' is in mode '$docker_connector_mode', not platform_preset — an administrator's decision; set it on the integrations page before running S2"

  # Legacy 1153: which compose projects the gate may change is the administrator's list too.
  restart_target_allow || fail "connect-docker-change-scope" "$RESTART_TARGET_ERROR"
  pass "connect-docker-change-scope" "gatekeeper-docker may change compose project $RESTART_TARGET_PROJECT (administrator step done as SQL; the list was $RESTART_TARGET_LIST_WAS before)"

  # `enable_gate_instance` refuses an instance that has not announced any Operations yet
  # (`gate_not_ready`); a gate that has just started needs a moment.
  docker_gate_ready=""
  attempt=0
  while [ "$attempt" -lt 30 ]; do
    docker_gate_ready=$(psql_ws "select (last_seen_at is not null and jsonb_array_length(operations) > 0)::text from gate_instances where gate_id='gatekeeper-docker'")
    [ "$docker_gate_ready" = "true" ] && break
    attempt=$((attempt + 1))
    sleep 2
  done
  [ "$docker_gate_ready" = "true" ] || fail "connect-docker-ready" "gatekeeper-docker announced no Operations within 60s (last_seen_at / operations on its gate_instances row)"
  pass "connect-docker-ready" "gatekeeper-docker has announced its Operations"

  # Legacy 311: an enable names the manifest digest its preview showed (R-18).
  out=$(cap "$ALICE_KEY" preview_gate_instance_enable "{\"gateId\":\"gatekeeper-docker\"}" "d.result.manifestDigest")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-docker-enable" "preview_gate_instance_enable(gatekeeper-docker) HTTP $status: $(parse_kv "$out" BODY)"
  docker_manifest_digest=$(parse_kv "$out" EXTRACTED)
  [ -n "$docker_manifest_digest" ] || fail "connect-docker-enable" "no manifestDigest in the preview: $(parse_kv "$out" BODY)"
  out=$(cap "$ALICE_KEY" enable_gate_instance "{\"gateId\":\"gatekeeper-docker\",\"manifestDigest\":\"$docker_manifest_digest\"}" "d.result.gatekeeperId")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-docker-enable" "enable_gate_instance(gatekeeper-docker) HTTP $status: $(parse_kv "$out" BODY)"
  GATEKEEPER_ID_DOCKER=$(parse_kv "$out" EXTRACTED)
  [ -n "$GATEKEEPER_ID_DOCKER" ] || fail "connect-docker-enable" "no gatekeeperId in response: $(parse_kv "$out" BODY)"
  pass "connect-docker-enable" "gatekeeperId=$GATEKEEPER_ID_DOCKER (Operations published by enable_gate_instance)"

  out=$(cap "$ALICE_KEY" connect_gatekeeper "{\"gatekeeperId\":\"$GATEKEEPER_ID_DOCKER\",\"principalId\":\"$ALICE_PRINCIPAL_ID\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-docker-grant" "connect_gatekeeper(docker) HTTP $status: $(parse_kv "$out" BODY)"
  pass "connect-docker-grant" "docker gatekeeper granted to alice"
}

# P0b (one landing path; STATUS leftover 118 remainder ①). (1) Every Gatekeeper connections_step
# connected has exactly one origin record, written by `landGatekeeper`: the ssh and http self
# connections a `workspace_self_connections` row each, the catalog docker gate a
# `workspace_gate_links` row, and no Gatekeeper in this workspace without one. (2) A second
# `create_connection` to an address this workspace already connected (a trailing slash does not
# make it another) is refused 409 `endpoint_already_connected` before the gate is contacted — no
# secret is even sent — and writes no Gatekeeper. (3) The platform's cut-off for a self connection
# reaches a real call: alice's observe of the http gate's `stock.get` goes through, is refused as
# disabled by the platform while the connection is suspended, and goes through again once it is
# resumed. This script has no administrator login, so the administrator's suspend / resume is the
# SQL below (the same way connections_step enables the docker instance); the capabilities
# themselves (`suspend_self_connection` / `resume_self_connection` — their platform audit row, the
# workspace's entry Handles re-issued) are covered by the kernel's integration tests.
landing_step() {
  origins=$(psql_ws "select
      (select count(*) from workspace_self_connections
        where workspace_id='$WORKSPACE_ID' and suspended_at is null
          and gatekeeper_object_id in ('$GATEKEEPER_ID_SSH','$GATEKEEPER_ID_HTTP'))
      || '/' ||
      (select count(*) from workspace_gate_links
        where workspace_id='$WORKSPACE_ID' and gatekeeper_object_id='$GATEKEEPER_ID_DOCKER')
      || '/' ||
      (select count(*) from objects o
        where o.workspace_id='$WORKSPACE_ID' and o.object_type='Gatekeeper'
          and not exists (select 1 from workspace_self_connections s
                           where s.workspace_id=o.workspace_id and s.gatekeeper_object_id=o.id)
          and not exists (select 1 from workspace_gate_links l
                           where l.workspace_id=o.workspace_id and l.gatekeeper_object_id=o.id))")
  [ "$origins" = "2/1/0" ] || fail "landing-origins" "expected 2 self connections (ssh, http) / 1 catalog link (docker) / 0 Gatekeepers without an origin, got '$origins'"
  pass "landing-origins" "ssh + http: self connections; docker: catalog link; no Gatekeeper without an origin"

  gatekeepers_before=$(psql_ws "select count(*) from objects where workspace_id='$WORKSPACE_ID' and object_type='Gatekeeper'")
  out=$(cap "$ALICE_KEY" create_connection \
    "{\"kind\":\"http\",\"target\":\"accept_s2_api_again\",\"endpoint\":\"http://accept-s2-http-gate:8090/\",\"credentialKind\":\"shared\"}" \
    "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "409" ] || fail "landing-duplicate-refused" "create_connection to the http gate's address again must be refused (409), got HTTP $status: $(parse_kv "$out" BODY)"
  case "$(parse_kv "$out" BODY)" in
    *endpoint_already_connected*) : ;;
    *) fail "landing-duplicate-refused" "409 but not endpoint_already_connected: $(parse_kv "$out" BODY)" ;;
  esac
  gatekeepers_after=$(psql_ws "select count(*) from objects where workspace_id='$WORKSPACE_ID' and object_type='Gatekeeper'")
  [ "$gatekeepers_before" = "$gatekeepers_after" ] || fail "landing-duplicate-refused" "Gatekeeper count changed ($gatekeepers_before -> $gatekeepers_after) on a refused connection"
  pass "landing-duplicate-refused" "a second connection to http://accept-s2-http-gate:8090/ refused with endpoint_already_connected; no Gatekeeper written"

  out=$(cap "$ALICE_KEY" observe_operation "{\"gatekeeperId\":\"$GATEKEEPER_ID_HTTP\",\"operation\":\"stock.get\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "landing-suspend-baseline" "observe_operation(stock.get) on the http gate HTTP $status before any suspension: $(parse_kv "$out" BODY)"
  pass "landing-suspend-baseline" "alice observes stock.get through the http self connection"

  suspended=$(psql_ws "with u as (
      update workspace_self_connections
         set suspended_at = now(),
             suspended_by_user_id = coalesce(
               (select id from users where platform_role = 'admin' order by created_at limit 1),
               gen_random_uuid()),
             suspension_reason = 'accept_s2: platform cut-off check'
       where workspace_id='$WORKSPACE_ID' and gatekeeper_object_id='$GATEKEEPER_ID_HTTP'
         and suspended_at is null
      returning 1)
    select count(*) from u")
  [ "$suspended" = "1" ] || fail "landing-suspend-refuses" "could not suspend the http self connection (rows updated: '$suspended')"
  out=$(cap "$ALICE_KEY" observe_operation "{\"gatekeeperId\":\"$GATEKEEPER_ID_HTTP\",\"operation\":\"stock.get\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  body=$(parse_kv "$out" BODY)
  resumed=$(psql_ws "with u as (
      update workspace_self_connections
         set suspended_at = null, suspended_by_user_id = null, suspension_reason = null
       where workspace_id='$WORKSPACE_ID' and gatekeeper_object_id='$GATEKEEPER_ID_HTTP'
         and suspended_at is not null
      returning 1)
    select count(*) from u")
  [ "$resumed" = "1" ] || fail "landing-suspend-refuses" "could not resume the http self connection (rows updated: '$resumed') — this only affects this run's acceptance workspace; resume it on the integrations page before the next run"
  [ "$status" = "403" ] || fail "landing-suspend-refuses" "observe_operation while the self connection was suspended must be refused (403), got HTTP $status: $body"
  case "$body" in
    *operation_disabled*suspended*) : ;;
    *) fail "landing-suspend-refuses" "403 but not the suspension refusal: $body" ;;
  esac
  pass "landing-suspend-refuses" "suspended: observe refused as disabled by the platform (the connection is suspended)"

  out=$(cap "$ALICE_KEY" observe_operation "{\"gatekeeperId\":\"$GATEKEEPER_ID_HTTP\",\"operation\":\"stock.get\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "landing-resume-restores" "observe_operation(stock.get) after resume HTTP $status: $(parse_kv "$out" BODY)"
  pass "landing-resume-restores" "resumed: the same observe goes through again"
}

# S5.1 (docs/development-tasks.md §5b S5.1): the kernel now refuses a Link whose LinkType the
# workspace's *published* ontology does not declare (400 `ontology_violation`, or written +
# audited when the workspace's ontology enforcement is `warn`). The docker-restart Worker's
# result contract (deploy/fake-llm/server.mjs `dockerRestartScenario`) asserts
# `AcceptS2Container --accept_s2_restarted--> AcceptS2Observation` — types no domain pack
# declares — so this workspace publishes them first, the way any workspace adopts a new domain:
# `propose_ontology_change` (a draft, private to the proposer) then `publish_ontology_version`.
# `identityKey`s match the identities the scenario submits (`containerId`; `containerId` + `kind`)
# — S5.2's identity validation reads them too. The guard itself is asserted by accept_s3.sh's
# `ontology_guard_step` (a deliberate violation → 400), not repeated here.
ontology_step() {
  out=$(cap "$ALICE_KEY" propose_ontology_change \
    '{"change":{"objectTypes":[{"name":"AcceptS2Container","description":"accept_s2: a container the docker-restart Worker acted on","identityKey":["containerId"]},{"name":"AcceptS2Observation","description":"accept_s2: one observation the Worker reported about a container","identityKey":["containerId","kind"]}],"linkTypes":[{"name":"accept_s2_restarted","domain":"AcceptS2Container","range":"AcceptS2Observation","description":"accept_s2: the Worker requested a restart of this container and reported it"}]}}' \
    "d.result.id+':'+d.result.version")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "ontology-propose" "propose_ontology_change HTTP $status: $(parse_kv "$out" BODY)"
  ONTOLOGY_REF=$(parse_kv "$out" EXTRACTED)
  ONTOLOGY_ID=${ONTOLOGY_REF%%:*}
  ONTOLOGY_VERSION=${ONTOLOGY_REF##*:}
  [ -n "$ONTOLOGY_ID" ] && [ -n "$ONTOLOGY_VERSION" ] || fail "ontology-propose" "no id/version in response: $(parse_kv "$out" BODY)"
  pass "ontology-propose" "accept-s2 ontology drafted: $ONTOLOGY_ID v$ONTOLOGY_VERSION"

  out=$(cap "$ALICE_KEY" publish_ontology_version "{\"id\":\"$ONTOLOGY_ID\",\"version\":$ONTOLOGY_VERSION}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "ontology-publish" "publish_ontology_version HTTP $status: $(parse_kv "$out" BODY)"
  pass "ontology-publish" "accept-s2 ontology published (AcceptS2Container, AcceptS2Observation, accept_s2_restarted)"
}

# Proposes + publishes the general-purpose `ops-runner` WorkerDefinition (ontology/ops-runner.yaml
# — not seeded by create-workspace, unlike entry-agent.yaml) with `capabilities`/`gates` extended
# to what this script's Workers need: `request_action` (execute-class — omitted defaults to the
# worker ceiling *minus* every execute-class capability, packages/shared/src/worker-definition.ts's
# own doc comment), `assert_fact` (legacy 1186: a list without it declares a Worker that writes no
# Facts, and the docker restart's report writes the one step 7 reads) and the three Gatekeeper ids
# just connected above. Reads the real checked-in
# YAML (via the `yaml` package already vendored in the kernel image) rather than reinventing its
# prompt text. `name`/`description` (optional per that same schema) are added here — the literal
# word "restart" in the description is what makes `find_workers({need:"restart"})` (S2.12 step 2's
# chat-driven half, deploy/fake-llm/server.mjs's `entryRestartChatScenario`) actually match this
# definition: `substrate/graph/find-means.ts`'s ILIKE-over-properties search requires the whole
# `need` string as one contiguous substring somewhere in the WorkerDefinition's graph-projected
# properties, not a per-word match.
ops_runner_step() {
  # stdout alone is the JSON. `docker compose run` writes its own progress and warning lines to
  # stderr, so stderr is not captured: it goes to the suite's log, above the FAIL line.
  yaml_json=$(docker compose run --rm --no-deps -T -v "$(pwd)/ontology:/tmp/ontology:ro" kernel node -e "
import('yaml').then(({ parse }) => import('node:fs/promises').then(async ({ readFile }) => {
  const raw = await readFile('/tmp/ontology/ops-runner.yaml', 'utf8');
  const doc = parse(raw);
  delete doc.kind;
  doc.name = 'ops-runner';
  doc.description = 'General-purpose Worker for delegated tasks: restart containers, run commands on connected systems, and observe connected APIs.';
  doc.capabilities = ['request_action', 'assert_fact'];
  doc.gates = ['$GATEKEEPER_ID_SSH', '$GATEKEEPER_ID_HTTP', '$GATEKEEPER_ID_DOCKER'];
  // Same fake model as alice's entry agent — a Worker without \`model\` falls back to the host's
  // default provider, which is the real one outside this script.
  doc.model = '${ACCEPT_S2_MODEL:-fake/fake-echo}';
  process.stdout.write(JSON.stringify(doc));
}));
" </dev/null)
  yaml_rc=$?
  case "$yaml_rc:$yaml_json" in
    '0:{'*) : ;;
    *) fail "ops-runner-yaml" "could not parse ontology/ops-runner.yaml (exit $yaml_rc, errors are on stderr above): $yaml_json" ;;
  esac

  out=$(cap "$ALICE_KEY" propose_worker_definition "{\"kind\":\"worker\",\"definition\":$yaml_json}" "JSON.stringify([d.result.id, d.result.version])")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "ops-runner-propose" "propose_worker_definition HTTP $status: $(parse_kv "$out" BODY)"
  pair=$(parse_kv "$out" EXTRACTED)
  OPS_RUNNER_ID=$(printf '%s' "$pair" | sed -n 's/\["\([^"]*\)".*/\1/p')
  OPS_RUNNER_VERSION=$(printf '%s' "$pair" | sed -n 's/.*,\([0-9]*\)\]/\1/p')
  [ -n "$OPS_RUNNER_ID" ] && [ -n "$OPS_RUNNER_VERSION" ] || fail "ops-runner-propose" "could not parse [definitionId, version] from $pair"
  pass "ops-runner-propose" "definitionId=$OPS_RUNNER_ID version=$OPS_RUNNER_VERSION"

  out=$(cap "$ALICE_KEY" publish_worker_definition "{\"definitionId\":\"$OPS_RUNNER_ID\",\"version\":$OPS_RUNNER_VERSION}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "ops-runner-publish" "publish_worker_definition HTTP $status: $(parse_kv "$out" BODY)"
  pass "ops-runner-publish" "ops-runner@$OPS_RUNNER_VERSION published"
}

# Counts `tasks` rows for this workspace (used by step 3's "no Task/Worker created" assertion and
# by the step 2 chat-gap evidence).
task_count() {
  docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select count(*) from tasks where workspace_id='$WORKSPACE_ID'" </dev/null 2>/dev/null
}

# S2.12 step 2: "A chats '重启测试容器' -> entry agent find_* -> invoke_worker -> approval card ->
# A approves -> execution -> explain over the whole chain."
#
# Asserts the real chat-driven chain: entry mode is expected (as of packages/platform-extension's
# forthcoming entry-mode-tools fix) to register find_workers/invoke_worker as real tools and call
# them over the Handle channel — deploy/fake-llm/server.mjs's `entryRestartChatScenario` drives
# find_workers({need:'restart'}) -> invoke_worker({definitionId, version, input, wait:false})
# chained off each *real* tool result, then a final text naming the returned taskId.
#
# `step2-chat-entry-tools` below is a hard FAIL (not a SKIP) when the entry agent's reply shows the
# chain did not resolve: either packages/platform-extension has not deployed the entry-mode-tools
# fix yet, OR (a distinct, deeper finding that may still apply to this *execute-class* step even
# once that fix lands — see docs/runbooks/host-accept-s2.md "已知偏离") a real entry Handle can
# never satisfy `ops-runner`'s declared `request_action` need at all: `governance/capability/
# handles.ts`'s `ENTRY_CEILING_CAPABILITIES` structurally excludes `request_action` by capability
# *name* (I11/§5.3 item 11) regardless of the target Operation's mode. (Step 3's own observe path
# below is not subject to this — its entry tool calls a *different*, observe-only capability,
# `observe_operation`, not `request_action`; see that step's own comment.) This script cannot
# distinguish "tool not registered" from "registered but attenuation-rejected" from the chat reply
# alone; either way the fix is packages/platform-extension/packages/kernel territory, not this
# script's.
#
# Gate-tool registration ordering: the entry container registers `<gate>.<op>` tools once, at
# `session_start`, from `list_allowed_operations` — which only lists Gatekeepers already in the
# entry Handle's `resources.gatekeeper` *at the moment that Handle was issued* (populated from
# `connect_gatekeeper` Grants — `ensureEntryHandle`). `connections_step` (all three
# `connect_gatekeeper` calls) already runs before this function's first chat message in this
# script's own top-level run order, so alice's entry container is never spawned — and never gets a
# Handle issued — before those Grants exist; `resident_stop` below is a defensive no-op in the
# normal case, guarding only against a stale/rerun scenario where alice's container might already
# be running with an older Handle.
step2_docker_restart() {
  tasks_before=$(task_count)

  # Defensive: force a fresh Handle (and therefore a fresh list_allowed_operations gate-tool
  # registration) for alice's entry container before her first chat message ever spawns it — see
  # this function's own header comment on registration ordering. A no-op (404-ish, ignored) when
  # no container is running yet, which is the expected case here.
  resident_stop "$ALICE_PRINCIPAL_ID" >/dev/null 2>&1

  chat_out=$(run_driver send-and-wait "$ALICE_KEY" "" "重启测试容器 CONTAINER_ID=$RESTART_TARGET_ID" 90000)
  ALICE_CHAT_ID=$(parse_kv "$chat_out" CHAT_ID)
  [ -n "$ALICE_CHAT_ID" ] || fail "step2-chat-restart" "no CHAT_ID from send-and-wait: $chat_out"

  history_out=$(run_driver get-history "$ALICE_KEY" "$ALICE_CHAT_ID" "(d.filter(m=>m.role==='assistant').pop()||{}).text||''")
  last_reply=$(parse_kv "$history_out" EXTRACTED)
  case "$last_reply" in
    *"did not resolve"*|"")
      fail "step2-chat-entry-tools" "kernel/platform-extension entry tools not deployed — needs PR fix/entry-mode-tools (last assistant reply: '$last_reply')"
      ;;
  esac
  pass "step2-chat-reply" "entry agent replied: $last_reply"

  tasks_after=$(task_count)
  case "$tasks_before$tasks_after" in
    *[!0-9]*|'') fail "step2-chat-task-created" "could not read tasks count (before='$tasks_before' after='$tasks_after')" ;;
  esac
  [ "$tasks_after" -gt "$tasks_before" ] || fail "step2-chat-task-created" "tasks count did not increase ($tasks_before -> $tasks_after) after '重启测试容器' — expected a chat-driven invoke_worker call to create a Task"

  task_row=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select id||'|'||worker_definition_id from tasks where workspace_id='$WORKSPACE_ID' order by created_at desc limit 1" \
    </dev/null 2>/dev/null)
  new_task_id=$(printf '%s' "$task_row" | cut -d'|' -f1)
  new_task_def_id=$(printf '%s' "$task_row" | cut -d'|' -f2)
  [ -n "$new_task_id" ] || fail "step2-chat-task-created" "could not read the newly-created Task row"
  [ "$new_task_def_id" = "$OPS_RUNNER_ID" ] || fail "step2-chat-task-created" "new Task $new_task_id has worker_definition_id=$new_task_def_id, expected ops-runner ($OPS_RUNNER_ID)"
  pass "step2-chat-task-created" "Task $new_task_id created via chat, worker_definition_id=ops-runner ($OPS_RUNNER_ID)"

  # invoke_worker was called by the entry agent with wait:false (§8.2's asynchronous model — a
  # chat turn must not block on the spawned Worker), so the pending ActionRequest may not exist
  # yet the instant the chat turn settles; poll instead of a single immediate check.
  AR_ID_DOCKER=""
  attempt=0
  while [ "$attempt" -lt 30 ]; do
    # Select the row's own `id` on the JS side: a greedy sed over the JSON picked the *last*
    # `"id":"…"` — which is the container id inside `params` (container.restart {id}) — and the
    # seventh host run then approved a container id (500) and looked for a card under it (miss).
    out=$(cap "$ALICE_KEY" list_pending "{}" "String((((d.result.items||[]).filter(r=>r.gatekeeperId==='$GATEKEEPER_ID_DOCKER'))[0]||{}).id||'')")
    status=$(parse_kv "$out" HTTP_STATUS)
    [ "$status" = "200" ] || fail "step2-list-pending" "list_pending HTTP $status: $(parse_kv "$out" BODY)"
    AR_ID_DOCKER=$(parse_kv "$out" EXTRACTED)
    [ -n "$AR_ID_DOCKER" ] && break
    attempt=$((attempt + 1))
    sleep 2
  done
  [ -n "$AR_ID_DOCKER" ] || fail "step2-list-pending" "no pending ActionRequest for gatekeeper $GATEKEEPER_ID_DOCKER appeared within 60s of the chat-driven invoke_worker call"
  pass "step2-list-pending" "actionRequestId=$AR_ID_DOCKER"

  # S11 GO12: container.restart declares a target (gatekeepers/docker/manifest.json), so the
  # request records the container it acts on, from the published version and its own `id`. A
  # version published before GO12 declares none until a person confirms the refresh (a
  # loosening); the request then acts on the whole gate, as before. That is the expected state
  # right after an upgrade, so it passes: a SKIP would make the whole S2 exit non-zero
  # (apply-release.sh counts it as an acceptance failure).
  out=$(cap "$ALICE_KEY" get_action "{\"actionRequestId\":\"$AR_ID_DOCKER\"}" \
    "(t=>t===null||t===undefined?'none':(t.objectType==='Container'&&Array.isArray(t.identity)&&t.identity.length===1&&String(t.identity[0])===String((d.result.params||{}).id)?'ok':'bad '+JSON.stringify(t)))(d.result.target)")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step2-request-target" "get_action HTTP $status: $(parse_kv "$out" BODY)"
  target_verdict=$(parse_kv "$out" EXTRACTED)
  case "$target_verdict" in
    ok) pass "step2-request-target" "$AR_ID_DOCKER records the Container it acts on, from its own id" ;;
    none)
      # Only a published version without a target may leave the request on the whole gate: on a
      # fresh database container.restart is published with one, and a missing snapshot there is a
      # broken insert path (review #488 on #876).
      out=$(cap "$ALICE_KEY" list_operations "{\"gatekeeperId\":\"$GATEKEEPER_ID_DOCKER\"}" \
        "(((d.result.items||[]).find(o=>o.name==='container.restart'&&o.status==='published'))||{}).target?'declared':'undeclared'")
      status=$(parse_kv "$out" HTTP_STATUS)
      [ "$status" = "200" ] || fail "step2-request-target" "list_operations HTTP $status: $(parse_kv "$out" BODY)"
      [ "$(parse_kv "$out" EXTRACTED)" = "undeclared" ] || fail "step2-request-target" "the published container.restart declares a target, yet $AR_ID_DOCKER recorded none"
      pass "step2-request-target" "$AR_ID_DOCKER acts on the whole gate, as before: the published container.restart declares no target yet (its governance refresh awaits the owner's confirmation)"
      ;;
    *) fail "step2-request-target" "unexpected target on $AR_ID_DOCKER: $target_verdict" ;;
  esac

  # A system card is a chat message whose `content` carries `kind`/`actionRequestId`
  # (application/linkage/content.ts); the driver may also expose them flattened — accept both.
  history_out=$(run_driver get-history "$ALICE_KEY" "$ALICE_CHAT_ID" "d.some(m=>{const c=(m&&m.content&&typeof m.content==='object')?m.content:m;return c&&c.kind==='system.action_pending'&&c.actionRequestId==='$AR_ID_DOCKER';})")
  card_found=$(parse_kv "$history_out" EXTRACTED)
  if [ "$card_found" = "true" ]; then
    pass "step2-approval-card" "system.action_pending card for $AR_ID_DOCKER landed in alice's chat"
  else
    skip "step2-approval-card" "system.action_pending card for $AR_ID_DOCKER not found in alice's chat history (S2.11 linkage) — approval flow itself still verified below via list_pending/approve/get_action"
  fi

  out=$(cap "$ALICE_KEY" approve "{\"actionRequestId\":\"$AR_ID_DOCKER\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step2-approve" "approve HTTP $status: $(parse_kv "$out" BODY)"
  pass "step2-approve" "alice approved $AR_ID_DOCKER"

  executed=0
  attempt=0
  while [ "$attempt" -lt 15 ]; do
    out=$(cap "$ALICE_KEY" get_action "{\"actionRequestId\":\"$AR_ID_DOCKER\"}" "d.result.status")
    ar_status=$(parse_kv "$out" EXTRACTED)
    if [ "$ar_status" = "executed" ]; then
      executed=1
      break
    fi
    attempt=$((attempt + 1))
    sleep 2
  done
  [ "$executed" = "1" ] || fail "step2-executed" "ActionRequest $AR_ID_DOCKER did not reach status=executed within 30s (last status: $ar_status)"
  pass "step2-executed" "ActionRequest $AR_ID_DOCKER executed"

  fact_id=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select id from links where workspace_id='$WORKSPACE_ID' and link_type='accept_s2_restarted' order by recorded_at desc limit 1" \
    </dev/null 2>/dev/null)
  [ -n "$fact_id" ] || fail "step2-explain" "no accept_s2_restarted Fact found to explain (Worker result contract may not have landed yet)"

  out=$(cap "$ALICE_KEY" explain "{\"nodeId\":\"$fact_id\"}" "d.ok===true")
  status=$(parse_kv "$out" HTTP_STATUS)
  ok=$(parse_kv "$out" EXTRACTED)
  [ "$status" = "200" ] && [ "$ok" = "true" ] || fail "step2-explain" "explain($fact_id) HTTP $status ok=$ok: $(parse_kv "$out" BODY)"
  pass "step2-explain" "explain(Fact) -> Observation -> Activity -> Source + Principal chain resolved for the whole find_workers-less docker-restart run"

  DOCKER_RESTART_FACT_ID="$fact_id"
}

# Legacy 1153: what the docker gate may change does not depend on who approved it. alice asks for a
# restart of a container of the platform's own compose project and approves it herself; the gate
# refuses it, the request ends `failed` with the gate's reason, and the container was not touched.
# The container is accept-s2-openapi, another fixture: were the gate to restart it, nothing real
# would have been.
docker_change_scope_step() {
  own_id=$(docker compose --profile accept-s2 ps -q accept-s2-openapi </dev/null 2>/dev/null)
  own_started_before=$(docker inspect -f '{{.State.StartedAt}}' "$own_id" 2>/dev/null)
  [ -n "$own_id" ] && [ -n "$own_started_before" ] || fail "docker-change-scope" "could not read accept-s2-openapi's container id and StartedAt"
  out=$(cap "$ALICE_KEY" request_action "{\"gatekeeperId\":\"$GATEKEEPER_ID_DOCKER\",\"operation\":\"container.restart\",\"params\":{\"id\":\"$own_id\"}}" "d.result.id")
  scope_ar_id=$(parse_kv "$out" EXTRACTED)
  [ "$(parse_kv "$out" HTTP_STATUS)" = "200" ] && [ -n "$scope_ar_id" ] || fail "docker-change-scope" "request_action(container.restart) HTTP $(parse_kv "$out" HTTP_STATUS): $(parse_kv "$out" BODY)"
  out=$(cap "$ALICE_KEY" approve "{\"actionRequestId\":\"$scope_ar_id\"}" "")
  [ "$(parse_kv "$out" HTTP_STATUS)" = "200" ] || fail "docker-change-scope" "approve HTTP $(parse_kv "$out" HTTP_STATUS): $(parse_kv "$out" BODY)"
  scope_ar=""
  attempt=0
  while [ "$attempt" -lt 15 ]; do
    out=$(cap "$ALICE_KEY" get_action "{\"actionRequestId\":\"$scope_ar_id\"}" "d.result.status+' '+(d.result.failureReason||'')")
    scope_ar=$(parse_kv "$out" EXTRACTED)
    case "$scope_ar" in executed* | failed*) break ;; esac
    attempt=$((attempt + 1))
    sleep 2
  done
  case "$scope_ar" in
    "failed operation_refused: change_scope_platform_project: "*) ;;
    *) fail "docker-change-scope" "an approved restart of a container of the platform's own compose project must end failed with the docker gate's refusal; $scope_ar_id reads '$scope_ar'" ;;
  esac
  own_started_after=$(docker inspect -f '{{.State.StartedAt}}' "$own_id" 2>/dev/null)
  [ "$own_started_after" = "$own_started_before" ] || fail "docker-change-scope" "accept-s2-openapi's StartedAt changed ($own_started_before -> $own_started_after) although $scope_ar_id was refused"
  pass "docker-change-scope" "$scope_ar_id, approved, was refused by the docker gate: accept-s2-openapi is in the platform's own compose project; the container did not restart, and the request carries the reason"
}

# S2.12 step 3: "A asks '测试 API 的 GET 返回什么' -> the entry agent observes directly through the
# http gate (observe-class operation), no Worker/Task is created (assert task count unchanged)."
#
# Asserts the real chat-driven chain: entry mode is expected to register the observe-class
# gate-projected tool `accept_s2_api_stock_get` (deploy/fake-llm/server.mjs's
# `entryObserveChatScenario` calls it, then echoes its *real* returned data). Unlike step 2, this
# tool is expected to call a dedicated observe-only capability, `observe_operation` — *not*
# `request_action` — so it is not subject to step 2's `ENTRY_CEILING_CAPABILITIES`/`request_action`
# caveat (see that step's own header comment); `audit_records.action='observe_operation'` and an
# Activity of kind `gatekeeper_observe` are the confirming evidence this step checks for, alongside
# "no Task row, no ActionRequest row" — same hard-FAIL-not-SKIP reasoning as step 2 for detecting
# an undeployed fix.
step3_observe_no_worker() {
  tasks_before=$(task_count)
  action_requests_before=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select count(*) from action_requests where workspace_id='$WORKSPACE_ID'" </dev/null 2>/dev/null)

  # New chat, not the step-2 one: fake-llm matches scenarios against the whole message history, so
  # asking in the restart chat replays the restart scenario (eighth host run). The linkage routes
  # system cards to alice's *most recent* chat (application/linkage/chat-targets.ts), so later card
  # checks must follow this new chat id too — hence ALICE_CHAT_ID is reassigned, not a second var.
  chat_out=$(run_driver send-and-wait "$ALICE_KEY" "" "测试 API 的 GET 返回什么" 60000)
  ALICE_CHAT_ID=$(parse_kv "$chat_out" CHAT_ID)
  [ -n "$ALICE_CHAT_ID" ] || fail "step3-chat-observe" "no CHAT_ID from send-and-wait: $chat_out"

  history_out=$(run_driver get-history "$ALICE_KEY" "$ALICE_CHAT_ID" "(d.filter(m=>m.role==='assistant').pop()||{}).text||''")
  last_reply=$(parse_kv "$history_out" EXTRACTED)
  case "$last_reply" in
    *"did not resolve"*|"")
      fail "step3-chat-entry-tools" "kernel/platform-extension entry tools not deployed — needs PR fix/entry-mode-tools (last assistant reply: '$last_reply')"
      ;;
  esac
  case "$last_reply" in
    *NXT*) : ;;
    *) fail "step3-chat-reply" "entry agent's reply did not contain the fixture's stock payload ('NXT'): $last_reply" ;;
  esac
  pass "step3-chat-reply" "entry agent replied with the fixture's real stock payload: $last_reply"

  # Legacy 160: the Turn's tool call is stored, not only streamed — what a reload shows
  # (`role: 'tool'` records, read by the driver with `get_turn_tool_calls` once the Turn ended),
  # each with the name it was called by and how it ended live (deploy/accept/driver.mjs
  # send-and-wait, TOOL_RECORD*). Before this, only a manual check after each release.
  tool_calls=$(parse_kv "$chat_out" TOOL_CALLS)
  tool_names=$(parse_kv "$chat_out" TOOL_NAMES)
  tool_records=$(parse_kv "$chat_out" TOOL_RECORDS)
  tool_records_error=$(parse_kv "$chat_out" TOOL_RECORDS_ERROR)
  tool_mismatch=$(parse_kv "$chat_out" TOOL_RECORD_MISMATCH)
  case ",$tool_names," in
    *,accept_s2_api_stock_get,*) : ;;
    *) fail "step3-tool-call-records" "no accept_s2_api_stock_get call among the Turn's live tool events (${tool_calls:-0} call(s): '$tool_names') — nothing to check its records against" ;;
  esac
  [ -n "$tool_records" ] || fail "step3-tool-call-records" "the Turn's tool-call records were not read: ${tool_records_error:-the Turn did not end}"
  [ "$tool_records" -ge 1 ] || fail "step3-tool-call-records" "no tool-call record stored for the Turn, which made ${tool_calls} call(s) live ($tool_names)"
  [ -z "$tool_mismatch" ] || fail "step3-tool-call-records" "the Turn's stored tool-call records disagree with its live events: $tool_mismatch"
  pass "step3-tool-call-records" "$tool_records tool-call record(s) stored for the Turn, each matching its live call by name and outcome ($tool_names)"

  observe_op_count=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select count(*) from audit_records where workspace_id='$WORKSPACE_ID' and action='observe_operation'" \
    </dev/null 2>/dev/null)
  [ -n "$observe_op_count" ] && [ "$observe_op_count" != "0" ] || fail "step3-observe-operation-audited" "no audit_records row with action='observe_operation' found for this workspace — expected the entry gate tool to call that capability"
  pass "step3-observe-operation-audited" "audit_records shows $observe_op_count observe_operation call(s)"

  tasks_after=$(task_count)
  [ "$tasks_before" = "$tasks_after" ] || fail "step3-chat-no-task" "tasks count changed ($tasks_before -> $tasks_after) after an observe-only chat message — an observe-class gate call must never create a Task"
  pass "step3-chat-no-task" "tasks count unchanged ($tasks_before) — observe-class gate tool call via chat never creates a Task/Worker"

  action_requests_after=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select count(*) from action_requests where workspace_id='$WORKSPACE_ID'" </dev/null 2>/dev/null)
  [ "$action_requests_before" = "$action_requests_after" ] || fail "step3-no-action-request" "action_requests count changed ($action_requests_before -> $action_requests_after) after an observe-only chat message"
  pass "step3-no-action-request" "action_requests count unchanged ($action_requests_before) — observe_operation never creates an ActionRequest"
}

# S2.12 steps 4 and 5, interleaved (step 5 needs a genuinely pending ActionRequest, which step 4's
# first invocation naturally produces before it gets approved):
#   4. Worker runs one *unclassified* command on the SSH host -> approval card -> "always allow"
#      -> the second identical run produces no card (auto-approved and executed).
#   5. User B (member) tries to approve an action in A's scope -> 403.
step4_step5_ssh_always_allow() {
  ssh_command="uptime"

  out=$(cap "$ALICE_KEY" invoke_worker \
    "{\"definitionId\":\"$OPS_RUNNER_ID\",\"version\":$OPS_RUNNER_VERSION,\"input\":\"ACCEPT_S2_SCENARIO=ssh_run COMMAND=$ssh_command\",\"wait\":true,\"timeout\":90,\"gates\":[\"$GATEKEEPER_ID_SSH\"]}" \
    "d.result.status")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step4-invoke-worker-1" "invoke_worker HTTP $status: $(parse_kv "$out" BODY)"
  pass "step4-invoke-worker-1" "first ssh Worker run -> $(parse_kv "$out" EXTRACTED)"

  out=$(cap "$ALICE_KEY" list_pending "{}" "JSON.stringify((d.result.items||[]).filter(r=>r.gatekeeperId==='$GATEKEEPER_ID_SSH'))")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step4-list-pending-1" "list_pending HTTP $status: $(parse_kv "$out" BODY)"
  matches=$(parse_kv "$out" EXTRACTED)
  AR_ID_SSH1=$(printf '%s' "$matches" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p' | head -1)
  [ -n "$AR_ID_SSH1" ] || fail "step4-list-pending-1" "no pending ActionRequest for gatekeeper $GATEKEEPER_ID_SSH: $matches"
  pass "step4-list-pending-1" "actionRequestId=$AR_ID_SSH1 (unclassified command, no auto-approve policy yet)"

  history_out=$(run_driver get-history "$ALICE_KEY" "$ALICE_CHAT_ID" "d.some(m=>{const c=(m&&m.content&&typeof m.content==='object')?m.content:m;return c&&c.kind==='system.action_pending'&&c.actionRequestId==='$AR_ID_SSH1';})")
  card_found=$(parse_kv "$history_out" EXTRACTED)
  if [ "$card_found" = "true" ]; then
    pass "step4-approval-card" "system.action_pending card for $AR_ID_SSH1 landed in alice's chat"
  else
    skip "step4-approval-card" "system.action_pending card for $AR_ID_SSH1 not found in alice's chat history (S2.11 linkage)"
  fi

  # --- step 5: bob (member) tries to approve alice's pending ActionRequest -> 403 ---
  out=$(cap "$BOB_KEY" approve "{\"actionRequestId\":\"$AR_ID_SSH1\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "403" ] || fail "step5-bob-forbidden" "bob (member) approving \$AR_ID_SSH1 returned HTTP $status (expected 403): $(parse_kv "$out" BODY)"
  pass "step5-bob-forbidden" "bob (member) approve($AR_ID_SSH1) -> 403"

  # ActionRequest must still be pending after bob's rejected attempt.
  out=$(cap "$ALICE_KEY" get_action "{\"actionRequestId\":\"$AR_ID_SSH1\"}" "d.result.status")
  ar_status=$(parse_kv "$out" EXTRACTED)
  [ "$ar_status" = "pending_approval" ] || fail "step5-still-pending" "ActionRequest $AR_ID_SSH1 status is '$ar_status' after bob's forbidden attempt, expected still pending_approval"
  pass "step5-still-pending" "ActionRequest $AR_ID_SSH1 unaffected by bob's forbidden attempt"

  out=$(cap "$ALICE_KEY" approve "{\"actionRequestId\":\"$AR_ID_SSH1\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step4-approve-1" "approve HTTP $status: $(parse_kv "$out" BODY)"
  pass "step4-approve-1" "alice approved $AR_ID_SSH1"

  executed=0
  attempt=0
  while [ "$attempt" -lt 15 ]; do
    out=$(cap "$ALICE_KEY" get_action "{\"actionRequestId\":\"$AR_ID_SSH1\"}" "d.result.status")
    ar_status=$(parse_kv "$out" EXTRACTED)
    if [ "$ar_status" = "executed" ]; then
      executed=1
      break
    fi
    attempt=$((attempt + 1))
    sleep 2
  done
  [ "$executed" = "1" ] || fail "step4-executed-1" "ActionRequest $AR_ID_SSH1 did not reach executed within 30s (last: $ar_status)"
  pass "step4-executed-1" "first ssh run executed"

  # --- "always allow this kind" (R-20 / D-15: keyed by gate + action kind; legacy 218: ticked on
  # the request just approved, it allows that request's definition only) ---
  out=$(cap "$ALICE_KEY" set_auto_approved_action_kind "{\"gatekeeperId\":\"$GATEKEEPER_ID_SSH\",\"actionKindTag\":\"ssh.run_command\",\"actionRequestId\":\"$AR_ID_SSH1\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step4-always-allow" "set_auto_approved_action_kind HTTP $status: $(parse_kv "$out" BODY)"
  pass "step4-always-allow" "gate policy: ssh.run_command on the ssh gate auto-approved from now on"

  out=$(cap "$ALICE_KEY" list_pending "{}" "(d.result.items||[]).filter(r=>r.gatekeeperId==='$GATEKEEPER_ID_SSH').length")
  pending_before_second=$(parse_kv "$out" EXTRACTED)

  # A fresh idempotencyKey makes this a deliberate second run: the first Task may still be
  # finishing (only its ActionRequest was awaited above), and an identical invoke_worker without a
  # key collapses onto a Task that is not yet terminal (R-54 / D-12).
  out=$(cap "$ALICE_KEY" invoke_worker \
    "{\"definitionId\":\"$OPS_RUNNER_ID\",\"version\":$OPS_RUNNER_VERSION,\"input\":\"ACCEPT_S2_SCENARIO=ssh_run COMMAND=$ssh_command\",\"wait\":true,\"timeout\":90,\"gates\":[\"$GATEKEEPER_ID_SSH\"],\"idempotencyKey\":\"accept-s2-step4-second-run-$(date +%s)\"}" \
    "d.result.status")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step4-invoke-worker-2" "invoke_worker (second run) HTTP $status: $(parse_kv "$out" BODY)"
  pass "step4-invoke-worker-2" "second ssh Worker run -> $(parse_kv "$out" EXTRACTED)"

  out=$(cap "$ALICE_KEY" list_pending "{}" "(d.result.items||[]).filter(r=>r.gatekeeperId==='$GATEKEEPER_ID_SSH').length")
  pending_after_second=$(parse_kv "$out" EXTRACTED)
  [ "$pending_after_second" = "$pending_before_second" ] || fail "step4-no-second-card" "list_pending for the ssh gatekeeper grew ($pending_before_second -> $pending_after_second) — second identical run produced a card instead of being auto-approved"
  pass "step4-no-second-card" "list_pending unchanged ($pending_before_second) — second identical run produced no approval card"

  ar_id_2=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select id from action_requests where workspace_id='$WORKSPACE_ID' and gatekeeper_id='$GATEKEEPER_ID_SSH' and id <> '$AR_ID_SSH1' order by requested_at desc limit 1" \
    </dev/null 2>/dev/null)
  [ -n "$ar_id_2" ] || fail "step4-second-auto-approved" "could not find the second ssh.run_command ActionRequest row"
  policy_decision_2=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select policy_decision from action_requests where workspace_id='$WORKSPACE_ID' and id='$ar_id_2'" \
    </dev/null 2>/dev/null)
  [ "$policy_decision_2" = "allow" ] || fail "step4-second-auto-approved" "second ActionRequest's policy_decision is '$policy_decision_2', expected 'allow'"
  pass "step4-second-auto-approved" "second ActionRequest ($ar_id_2) resolved policy_decision=allow (auto_approved) directly, no human decision required"
}

# S2.12 step 6: Worker container `env | grep -ci api_key` is 0; the Worker reaches
# https://example.com only via the egress proxy (success) and a direct LAN/internal address fails.
#
# Every real Worker container already runs this exact self-check unconditionally
# (deploy/worker-runtime/entrypoint.sh's own S2.9 "worker-mode self-check", before pi even starts)
# — this step additionally drives the same nexttime-ai-worker-runtime image directly (bypassing
# entrypoint.sh via --entrypoint sh, since platform-extension's worker mode registers no generic
# shell tool a fake-llm scenario could call — see docs/runbooks/host-accept-s2.md "已知偏离"), on
# the same isolated `workers` network and with the same HTTP(S)_PROXY a real spawned Worker gets
# (worker-supervisor's own HTTP_PROXY_FOR_WORKERS), for a literal, direct `env | grep -ci api_key`
# check plus the curl probes.
#
# Egress is fail-closed per *source* since the runtime hardening (review lane 6 / F6,
# `EGRESS_DENY_UNKNOWN_SOURCE` default on): the proxy only forwards for a client IP that
# worker-supervisor registered in its source map when it spawned that container. The ad-hoc
# `docker run` container below is deliberately NOT such a source, so it must now be *denied*
# (`unknown-source`, 403 — the 2026-09-08 regression run first surfaced this as a curl `000` on
# the old "expect 200" assertion, which was asserting the pre-hardening fail-open behaviour). The
# positive half of the invariant — a registered container does reach the public internet through
# the proxy — is checked from inside alice's resident entry container, which worker-supervisor
# spawned for steps 2–3 (registered as `entry:<workspace>:<alice>`; same image, same curl).
step6_env_and_egress() {
  # Plain `docker run` on the compose project's `workers` network: `docker compose run --network`
  # is not accepted by the compose version on the host (fourteenth run: "unknown flag: --network"),
  # and the build-only worker-runtime service declares no networks of its own. Same image, same
  # non-root user, same proxy env a real Worker receives (worker-supervisor spawn-spec) — but no
  # source registration, so the proxied probe uses plain http:// (a denied CONNECT would only show
  # up as curl exit 56 / http_code 000; a denied plain-HTTP request carries the proxy's own 403).
  # The proxy is named explicitly with `-x`: curl deliberately ignores an *uppercase* `HTTP_PROXY`
  # (httpoxy mitigation — only lowercase `http_proxy` is read for plain http, while `HTTPS_PROXY`
  # in either case is honoured), so relying on the env above sent the http:// probe direct, where
  # the internal `workers` network has no resolver (curl rc 6 / 000, third regression run).
  # worker-supervisor's spawn-spec sets both cases on real containers for exactly this reason
  # (its own S1.5a note); this ad-hoc run only mirrors the uppercase pair.
  out=$(docker run --rm --network "${COMPOSE_PROJECT_NAME:-nexttime-ai}_workers" --entrypoint sh \
    -e HTTP_PROXY=http://egress-proxy:3128 -e HTTPS_PROXY=http://egress-proxy:3128 \
    nexttime-ai-worker-runtime -c '
api_key_count=$(env | grep -ci api_key)
echo "API_KEY_COUNT=$api_key_count"
direct_code=$(curl -m 5 -sS -o /dev/null -w "%{http_code}" --noproxy "*" http://postgres:5432 2>/dev/null)
direct_rc=$?
echo "DIRECT_RC=$direct_rc"
echo "DIRECT_CODE=$direct_code"
unregistered_code=$(curl -m 10 -sS -o /dev/null -w "%{http_code}" -x http://egress-proxy:3128 http://example.com 2>/dev/null)
unregistered_rc=$?
echo "UNREGISTERED_RC=$unregistered_rc"
echo "UNREGISTERED_CODE=$unregistered_code"
' </dev/null 2>&1)

  api_key_count=$(parse_kv "$out" API_KEY_COUNT)
  [ "$api_key_count" = "0" ] || fail "step6-no-api-key-env" "env | grep -ci api_key = $api_key_count (expected 0): $out"
  pass "step6-no-api-key-env" "0 api_key-shaped env vars in the Worker image's env"

  direct_rc=$(parse_kv "$out" DIRECT_RC)
  direct_code=$(parse_kv "$out" DIRECT_CODE)
  if [ "$direct_rc" = "0" ] && [ "$direct_code" = "200" ]; then
    fail "step6-direct-lan-fails" "direct (non-proxied) curl to an internal address unexpectedly succeeded: $out"
  fi
  pass "step6-direct-lan-fails" "direct curl to an internal address failed as expected (curl rc=$direct_rc, http_code='$direct_code')"

  unregistered_code=$(parse_kv "$out" UNREGISTERED_CODE)
  [ "$unregistered_code" = "403" ] || fail "step6-unregistered-source-denied" "proxied curl http://example.com from an unregistered container -> '$unregistered_code' (expected 403 unknown-source): $out"
  pass "step6-unregistered-source-denied" "unregistered container -> 403 from egress-proxy (fail-closed per source)"

  # Positive half: alice's resident entry container was spawned (and its IP registered as an egress
  # source) by worker-supervisor for steps 2–3, and is still up (ENTRY_IDLE_TIMEOUT_MS default 30m).
  entry_container="nexttime-entry-${ALICE_PRINCIPAL_ID}"
  entry_running=$(docker inspect -f '{{.State.Running}}' "$entry_container" 2>/dev/null)
  if [ "$entry_running" != "true" ] && [ "$REAL" -eq 1 ]; then
    # Real-model mode: RUNS slow scenarios may outlast worker-supervisor's ENTRY_IDLE_TIMEOUT_MS,
    # so the resident container from the chats above can already be reaped — one short chat
    # brings it back (and re-registers it as an egress source) before the positive probe.
    run_driver send-and-wait "$ALICE_KEY" "" "ping" 120000 >/dev/null 2>&1
    entry_running=$(docker inspect -f '{{.State.Running}}' "$entry_container" 2>/dev/null)
  fi
  [ "$entry_running" = "true" ] || fail "step6-registered-egress-ok" "alice's entry container $entry_container is not running (State.Running='$entry_running') — steps 2–3 should have left it up"
  # leftover 63: bounded retry (3 attempts, 5s backoff — well under a minute total) on this
  # *positive* probe only. 2026-09-25 host acceptance (v0.21.0): this exact check failed twice in a
  # row with curl 000 while egress-proxy's own log showed the request as `allowed:true`,
  # `bytesDown:0` — an upstream TLS stall, not a platform rejection; the same probe run by hand
  # minutes later returned 200 three times. step6-direct-lan-fails / step6-unregistered-source-
  # denied above stay single, un-retried, fail-closed checks — never retry a probe that expects to
  # be denied.
  registered_retry_out=$(retry_http_code 3 5 docker exec "$entry_container" curl -m 10 -sS -o /dev/null -w '%{http_code}' -x http://egress-proxy:3128 https://example.com)
  registered_code=${registered_retry_out% *}
  registered_attempts=${registered_retry_out#* }
  [ "$registered_code" = "200" ] || fail "step6-registered-egress-ok" "proxied curl https://example.com from alice's registered entry container -> '$registered_code' (expected 200, after $registered_attempts/3 attempts)"
  pass "step6-registered-egress-ok" "registered entry container -> https://example.com 200 via egress-proxy (attempt $registered_attempts/3)"
}

# S2.12 step 7: the Facts written from the Worker result contract land in the graph with epistemic
# status `inferred` (design doc §5.6: agent -> inferred), asserted_by a real agent principal that
# identifies the WorkerDefinition (design decision replacing PR #84's interim
# `CallerPrincipal.viaAgent` downgrade flag — application/task/agent-principal.ts's
# `ensureWorkerAgentPrincipal`), with alice (the Task's on_behalf_of human) kept as provenance on
# the Activity, not as the asserter. Checks the Fact step 2's docker-restart Worker asserted
# (link_type='accept_s2_restarted').
step7_facts_inferred() {
  epistemic_status=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select epistemic_status from links where workspace_id='$WORKSPACE_ID' and id='$DOCKER_RESTART_FACT_ID'" \
    </dev/null 2>/dev/null)
  [ "$epistemic_status" = "inferred" ] || fail "step7-fact-inferred" "Fact $DOCKER_RESTART_FACT_ID has epistemic_status='$epistemic_status', expected 'inferred'"
  pass "step7-fact-inferred" "Fact $DOCKER_RESTART_FACT_ID (accept_s2_restarted, from the docker-restart Worker's report_result) has epistemic_status=inferred"

  asserted_by_kind=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select p.kind from links l join principals p on p.workspace_id = l.workspace_id and p.id = l.asserted_by where l.workspace_id='$WORKSPACE_ID' and l.id='$DOCKER_RESTART_FACT_ID'" \
    </dev/null 2>/dev/null)
  [ "$asserted_by_kind" = "agent" ] || fail "step7-fact-asserted-by-agent" "Fact $DOCKER_RESTART_FACT_ID asserted_by principal kind='$asserted_by_kind', expected 'agent' (application/task/agent-principal.ts's ensureWorkerAgentPrincipal)"

  asserted_by_display_name=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select p.display_name from links l join principals p on p.workspace_id = l.workspace_id and p.id = l.asserted_by where l.workspace_id='$WORKSPACE_ID' and l.id='$DOCKER_RESTART_FACT_ID'" \
    </dev/null 2>/dev/null)
  case "$asserted_by_display_name" in
    worker:*) ;;
    *) fail "step7-fact-asserted-by-agent" "Fact $DOCKER_RESTART_FACT_ID asserted_by principal display_name='$asserted_by_display_name', expected to start with 'worker:'" ;;
  esac
  pass "step7-fact-asserted-by-agent" "Fact asserted_by principal kind='agent' display_name='$asserted_by_display_name' (application/task/agent-principal.ts's ensureWorkerAgentPrincipal, one per (workspace, WorkerDefinition) — see docs/runbooks/host-accept-s2.md)"

  on_behalf_of=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select a.metadata->>'onBehalfOf' from links l join activities a on a.workspace_id = l.workspace_id and a.id = l.activity_id where l.workspace_id='$WORKSPACE_ID' and l.id='$DOCKER_RESTART_FACT_ID'" \
    </dev/null 2>/dev/null)
  [ "$on_behalf_of" = "$ALICE_PRINCIPAL_ID" ] || fail "step7-fact-on-behalf-of-alice" "worker_result Activity metadata.onBehalfOf='$on_behalf_of', expected alice's principal id '$ALICE_PRINCIPAL_ID'"
  pass "step7-fact-on-behalf-of-alice" "worker_result Activity metadata.onBehalfOf=$ALICE_PRINCIPAL_ID (human kept as provenance alongside the agent asserted_by — application/task/result.ts)"
}

# S3.12's own acceptance sentence ("接入一个 fixture MCP server ... 并 publish 后，对话中出现
# <gate>.<op> 工具" — the chat-tool-registration half is out of this script's scope, S3.13's
# session_start projection; this step covers the connection-flow half: "find_operations 命中").
# Mirrors connections_step's http-gate flow (request_connection -> create_connection ->
# publish_manifest -> find_operations) for kind:'mcp': no fronting Gatekeeper process is needed
# for the import itself (docker-compose.yml's accept-s2-mcp service comment) — `endpoint` and
# `manifestSource` both point straight at the fixture's own address, `credentialKind:'shared'`
# (the fixture's two tools need no credential, and 'shared' is also the one value that never
# makes `create_connection` POST a ConnectedAccount credential anywhere — the only thing that
# would actually need a live gate listening at `endpoint`). Appended after step 7 — additive only,
# steps 1-7 above are unchanged.
step8_mcp_connect() {
  up_out=$(docker compose --profile accept-s2 up -d accept-s2-mcp 2>&1)
  up_rc=$?
  if [ "$up_rc" -ne 0 ]; then
    fail "connect-mcp-fixture-up" "docker compose up failed: $(printf '%s' "$up_out" | tail -20)"
  fi
  pass "connect-mcp-fixture-up" "accept-s2-mcp up"

  out=$(cap "$ALICE_KEY" request_connection "{\"kind\":\"mcp\",\"target\":\"accept_s2_mcp\"}" "d.result.id")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-mcp-request" "request_connection(mcp) HTTP $status: $(parse_kv "$out" BODY)"
  CR_ID_MCP=$(parse_kv "$out" EXTRACTED)
  [ -n "$CR_ID_MCP" ] || fail "connect-mcp-request" "no connectionRequestId in response: $(parse_kv "$out" BODY)"
  pass "connect-mcp-request" "connectionRequestId=$CR_ID_MCP"

  # R-01: a connection secret even here — the kernel would present it on any later call to this
  # endpoint (the MCP fixture itself has no gate in front, so nothing needs to hold it).
  MCP_SECRET=$(mint_gate_secret "$ALICE_KEY" "connect-mcp-create")
  [ -n "$MCP_SECRET" ] || fail "connect-mcp-create" "mint_connection_secret returned no secret"

  # R-27 (2026-10-02 review): an owner-supplied manifestSource aimed at a platform service is
  # refused by the outbound-target predicate before the kernel fetches anything.
  out=$(cap "$ALICE_KEY" create_connection \
    "{\"kind\":\"mcp\",\"target\":\"accept_s2_mcp_r27\",\"endpoint\":\"http://accept-s2-mcp:8080\",\"connectionSecret\":\"$MCP_SECRET\",\"credentialKind\":\"shared\",\"manifestSource\":\"http://worker-supervisor:8081/task/00000000-0000-4000-8000-000000000000/terminate\"}" \
    "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "400" ] || fail "connect-mcp-target-refused" "create_connection with a worker-supervisor manifestSource must be refused (400), got HTTP $status: $(parse_kv "$out" BODY)"
  case "$(parse_kv "$out" BODY)" in
    *connection_target_refused*) pass "connect-mcp-target-refused" "manifestSource http://worker-supervisor:8081/... refused with connection_target_refused, nothing fetched" ;;
    *) fail "connect-mcp-target-refused" "400 but not connection_target_refused: $(parse_kv "$out" BODY)" ;;
  esac

  out=$(cap "$ALICE_KEY" create_connection \
    "{\"connectionRequestId\":\"$CR_ID_MCP\",\"kind\":\"mcp\",\"target\":\"accept_s2_mcp\",\"endpoint\":\"http://accept-s2-mcp:8080\",\"connectionSecret\":\"$MCP_SECRET\",\"credentialKind\":\"shared\",\"manifestSource\":\"http://accept-s2-mcp:8080\"}" \
    "d.result.gatekeeperId")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-mcp-create" "create_connection(mcp) HTTP $status: $(parse_kv "$out" BODY)"
  GATEKEEPER_ID_MCP=$(parse_kv "$out" EXTRACTED)
  [ -n "$GATEKEEPER_ID_MCP" ] || fail "connect-mcp-create" "no gatekeeperId in response: $(parse_kv "$out" BODY)"
  create_body=$(parse_kv "$out" BODY)
  case "$create_body" in
    *accept_s2_mcp_echo*) : ;;
    *) fail "connect-mcp-create" "importedOperationNames missing accept_s2_mcp_echo: $create_body" ;;
  esac
  case "$create_body" in
    *accept_s2_mcp_note*) : ;;
    *) fail "connect-mcp-create" "importedOperationNames missing accept_s2_mcp_note: $create_body" ;;
  esac
  pass "connect-mcp-create" "gatekeeperId=$GATEKEEPER_ID_MCP (imported both fixture tools from manifestSource tools/list)"

  # Pre-publish half of the same I16/I17 invariant s213-find-operations-pre-publish already checks
  # for the http gate: a freshly-imported draft manifest must not be visible yet.
  # Counts only this fixture's own operations (`accept_s2_mcp_*`): since S8 W2-K1 `find_*` tokenises
  # `need` and matches any token, so `accept_s2_mcp` also (rightly) surfaces the other accept_s2 gates'
  # *published* operations — the invariant is "no draft of this manifest", not "no results at all".
  out=$(cap "$ALICE_KEY" find_operations "{\"need\":\"accept_s2_mcp\"}" "d.result.items.filter((o) => String((o.properties || {}).name).startsWith('accept_s2_mcp_')).length")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-mcp-find-operations-pre-publish" "find_operations HTTP $status: $(parse_kv "$out" BODY)"
  pre_count=$(parse_kv "$out" EXTRACTED)
  [ "$pre_count" = "0" ] || fail "connect-mcp-find-operations-pre-publish" "find_operations('accept_s2_mcp') returned $pre_count of its own accept_s2_mcp_* operations before publish_manifest — draft manifest is visible (I16/I17 violation)"
  pass "connect-mcp-find-operations-pre-publish" "find_operations('accept_s2_mcp') misses before publish_manifest, as required"

  out=$(publish_manifest_as_read "$ALICE_KEY" "$GATEKEEPER_ID_MCP")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-mcp-publish" "publish_manifest(mcp) HTTP $status: $(parse_kv "$out" BODY)"
  pass "connect-mcp-publish" "mcp manifest published"

  out=$(cap "$ALICE_KEY" find_operations "{\"need\":\"accept_s2_mcp\"}" "d.result.items.filter((o) => String((o.properties || {}).name).startsWith('accept_s2_mcp_')).length")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "connect-mcp-find-operations-post-publish" "find_operations HTTP $status: $(parse_kv "$out" BODY)"
  post_count=$(parse_kv "$out" EXTRACTED)
  [ "$post_count" = "2" ] || fail "connect-mcp-find-operations-post-publish" "find_operations('accept_s2_mcp') returned $post_count of its own accept_s2_mcp_* operations after publish_manifest, expected both fixture tools (2)"
  pass "connect-mcp-find-operations-post-publish" "find_operations('accept_s2_mcp') sees both fixture tools after publish_manifest ($post_count result(s))"
}

# S11 GO5e-1: work that keeps going without the conversation, asked for in chat. "A asks the entry
# agent -> it finds the means (find_workers, find_operations) and proposes a goal (propose_goal),
# and cannot confirm it itself -> asking again in the same chat proposes nothing new -> A confirms
# it (a second confirm changes nothing) -> the advancer runs the one step on the ops-runner Worker
# -> the platform observes the test stock API and accepts the goal -> completed(achieved,
# verified_by_check), one Task for the step." deploy/fake-llm/server.mjs's entryGoalChatScenario
# scripts the entry agent (and its own confirm_goal attempt), goalStepScenario the step's Worker.
#
# Confirmation is the person's: entry mode registers no confirm_goal tool, and the kernel refuses
# the capability on any Handle (human channel only) — the run is still `proposed` after the Turn
# whichever of the two stopped the agent. The acceptance check is an observation the platform
# makes with A's authority, not anything the Worker reported: the step reports no Fact.
step9_goal_from_chat() {
  goal_nonce=$(real_token)
  goal_ask="发起验收目标 GOAL_NONCE=$goal_nonce"

  # A new chat, as step 3 explains (fake-llm picks the scenario from the history).
  chat_out=$(run_driver send-and-wait "$ALICE_KEY" "" "$goal_ask" 90000)
  GOAL_CHAT_ID=$(parse_kv "$chat_out" CHAT_ID)
  goal_turn_id=$(parse_kv "$chat_out" TURN_ID)
  [ -n "$GOAL_CHAT_ID" ] || fail "step9-goal-chat" "no CHAT_ID from send-and-wait: $chat_out"
  # Checked before the reply is read: a Turn that did not complete leaves no reply of its own, and
  # the failure below would then blame the goal tools for what is a stuck or failed Turn.
  goal_turn_status=$(parse_kv "$chat_out" TURN_STATUS)
  [ "$goal_turn_status" = "completed" ] || fail "step9-goal-proposed" "the Turn $goal_turn_id ended '${goal_turn_status:-not settled within 90s}', not completed"

  goal_reply=$(parse_kv "$(run_driver get-history "$ALICE_KEY" "$GOAL_CHAT_ID" "(d.filter(m=>m.role==='assistant').pop()||{}).text||''")" EXTRACTED)
  case "$goal_reply" in
    *"did not resolve"*|"")
      fail "step9-goal-proposed" "the entry agent did not propose a goal — goal tools not registered in entry mode, or a find_* step came back empty (last assistant reply: '$goal_reply')"
      ;;
  esac
  GOAL_ID=$(printf '%s' "$goal_reply" | sed -n 's/.*GOAL_ID=\([0-9a-f-]*\).*/\1/p')
  [ -n "$GOAL_ID" ] || fail "step9-goal-proposed" "no GOAL_ID in the entry agent's reply: '$goal_reply'"
  case "$goal_reply" in
    *"GOAL_STATUS=proposed"*"GOAL_CHANGED=true"*) : ;;
    *) fail "step9-goal-proposed" "propose_goal did not answer a new proposed run: '$goal_reply'" ;;
  esac
  pass "step9-goal-proposed" "the entry agent proposed goal $GOAL_ID in chat $GOAL_CHAT_ID"

  # The agent's own confirm_goal attempt (turn 4 of the scenario) did not confirm anything.
  case "$goal_reply" in
    *"CONFIRM_GOAL=unavailable"*) : ;;
    *) fail "step9-agent-cannot-confirm" "the entry agent's own confirm_goal call came back as a confirmation: '$goal_reply'" ;;
  esac
  out=$(cap "$ALICE_KEY" get_goal "{\"goalRunId\":\"$GOAL_ID\"}" "[d.result.status, d.result.confirmedAt === null ? 'unconfirmed' : 'confirmed', d.result.turnId].join(',')")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step9-agent-cannot-confirm" "get_goal HTTP $status: $(parse_kv "$out" BODY)"
  goal_state=$(parse_kv "$out" EXTRACTED)
  [ "$goal_state" = "proposed,unconfirmed,$goal_turn_id" ] || fail "step9-agent-cannot-confirm" "goal $GOAL_ID reads '$goal_state' after the Turn, expected 'proposed,unconfirmed,$goal_turn_id' (still proposed, proposed in that Turn)"
  pass "step9-agent-cannot-confirm" "the agent's confirm_goal attempt confirmed nothing: goal $GOAL_ID still proposed, its origin the Turn $goal_turn_id"

  # Asked again in the same chat: the idempotencyKey returns the same run, nothing new proposed.
  chat_out=$(run_driver send-and-wait "$ALICE_KEY" "$GOAL_CHAT_ID" "$goal_ask" 90000)
  # As above, and more so here: the chat's last assistant reply would otherwise be the first one.
  again_turn_status=$(parse_kv "$chat_out" TURN_STATUS)
  [ "$again_turn_status" = "completed" ] || fail "step9-goal-idempotent" "asking again: the Turn $(parse_kv "$chat_out" TURN_ID) ended '${again_turn_status:-not settled within 90s}', not completed"
  again_reply=$(parse_kv "$(run_driver get-history "$ALICE_KEY" "$GOAL_CHAT_ID" "(d.filter(m=>m.role==='assistant').pop()||{}).text||''")" EXTRACTED)
  again_id=$(printf '%s' "$again_reply" | sed -n 's/.*GOAL_ID=\([0-9a-f-]*\).*/\1/p')
  [ "$again_id" = "$GOAL_ID" ] || fail "step9-goal-idempotent" "asking again proposed '$again_id', expected the same run $GOAL_ID (reply: '$again_reply')"
  case "$again_reply" in
    *"GOAL_CHANGED=false"*) : ;;
    *) fail "step9-goal-idempotent" "asking again did not answer changed=false: '$again_reply'" ;;
  esac
  out=$(cap "$ALICE_KEY" list_goals "{\"limit\":100}" "d.result.items.filter((g) => g.statement.includes('$goal_nonce')).length")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step9-goal-idempotent" "list_goals HTTP $status: $(parse_kv "$out" BODY)"
  goal_count=$(parse_kv "$out" EXTRACTED)
  [ "$goal_count" = "1" ] || fail "step9-goal-idempotent" "list_goals shows $goal_count goals for this request, expected 1"
  pass "step9-goal-idempotent" "asking again in the same chat answered the same run $GOAL_ID (changed=false); one goal for the request"

  # A confirms it in the console's place; a second confirm changes nothing.
  out=$(cap "$ALICE_KEY" confirm_goal "{\"goalRunId\":\"$GOAL_ID\",\"revision\":1}" "[d.result.changed, d.result.createdStepRunIds.length].join(',')")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step9-goal-confirm" "confirm_goal HTTP $status: $(parse_kv "$out" BODY)"
  [ "$(parse_kv "$out" EXTRACTED)" = "true,1" ] || fail "step9-goal-confirm" "confirm_goal answered '$(parse_kv "$out" EXTRACTED)', expected changed=true with one StepRun: $(parse_kv "$out" BODY)"
  out=$(cap "$ALICE_KEY" confirm_goal "{\"goalRunId\":\"$GOAL_ID\",\"revision\":1}" "[d.result.changed, d.result.createdStepRunIds.length].join(',')")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step9-goal-confirm-again" "a second confirm_goal HTTP $status: $(parse_kv "$out" BODY)"
  [ "$(parse_kv "$out" EXTRACTED)" = "false,0" ] || fail "step9-goal-confirm-again" "a second confirm_goal answered '$(parse_kv "$out" EXTRACTED)', expected changed=false and no StepRun"
  pass "step9-goal-confirm" "alice confirmed goal $GOAL_ID (one StepRun); confirming again changed nothing"

  # The advancer runs the step, then the platform's own check; poll until the run settles.
  goal_state=""
  attempt=0
  while [ "$attempt" -lt 90 ]; do
    out=$(cap "$ALICE_KEY" get_goal "{\"goalRunId\":\"$GOAL_ID\"}" "[d.result.status, d.result.outcome || '', d.result.outcomeBasis || ''].join(',')")
    goal_state=$(parse_kv "$out" EXTRACTED)
    case "$goal_state" in
      completed,*|cancelled,*|failed,*|paused,*) break ;;
    esac
    attempt=$((attempt + 1))
    sleep 2
  done
  if [ "$goal_state" != "completed,achieved,verified_by_check" ]; then
    out=$(cap "$ALICE_KEY" get_goal "{\"goalRunId\":\"$GOAL_ID\"}" "JSON.stringify({pauseReason: d.result.pauseReason, steps: d.result.steps.map((s) => [s.stepKey, s.status, s.attempts.map((a) => a.status + ':' + (a.failureReason || ''))]), checks: d.result.acceptance.rounds.flatMap((r) => r.checks.map((c) => [r.round, c.checkKey, c.status, c.lastError]))})")
    fail "step9-goal-achieved" "goal $GOAL_ID ended '$goal_state', expected completed,achieved,verified_by_check — $(parse_kv "$out" EXTRACTED)"
  fi

  out=$(cap "$ALICE_KEY" get_goal "{\"goalRunId\":\"$GOAL_ID\"}" "(() => { const r = d.result.acceptance.rounds; const c = r.length ? r[r.length - 1].checks.find((x) => x.checkKey === 'stock-visible') : undefined; const s = d.result.steps[0]; return [d.result.steps.length, s ? s.status : 'none', s ? s.attempts.length : 0, c ? c.status : 'none', c && c.observationId ? 'observed' : 'unobserved'].join(','); })()")
  achieved=$(parse_kv "$out" EXTRACTED)
  [ "$achieved" = "1,succeeded,1,passed,observed" ] || fail "step9-goal-achieved" "goal $GOAL_ID completed but reads '$achieved', expected one step succeeded on its first attempt and the stock-visible check passed on an Observation"
  pass "step9-goal-achieved" "goal $GOAL_ID completed(achieved, verified_by_check): the step succeeded, the platform's own observation of stock.get passed"

  goal_tasks=$(psql_ws "select count(*) from tasks where workspace_id='$WORKSPACE_ID' and goal_run_id='$GOAL_ID'")
  [ "$goal_tasks" = "1" ] || fail "step9-goal-one-task" "goal $GOAL_ID has $goal_tasks Task rows, expected exactly one for its one step"
  pass "step9-goal-one-task" "one Task for the goal's one step"

  # S11 GO5e-2: the goal's milestones are status lines in the chat it was proposed from, in order,
  # the last one with its outcome; its step's Task reported there under its step; every milestone
  # but the proposal waits as a context item for that chat's next turn, the step's Task does not.
  # The outbox delivers after the run settles, so poll for the last milestone.
  goal_lines=""
  attempt=0
  while [ "$attempt" -lt 30 ]; do
    goal_lines=$(psql_ws "select string_agg(content->>'change', ',' order by sequence) from chat_messages where workspace_id='$WORKSPACE_ID' and chat_id='$GOAL_CHAT_ID' and role='system' and content->>'kind'='system.goal_update' and content->>'goalRunId'='$GOAL_ID'")
    case "$goal_lines" in
      *complete) break ;;
    esac
    attempt=$((attempt + 1))
    sleep 1
  done
  [ "$goal_lines" = "propose,confirm,verify,complete" ] || fail "step9-goal-milestones" "goal $GOAL_ID's milestones in chat $GOAL_CHAT_ID read '$goal_lines', expected propose,confirm,verify,complete"
  goal_end_line=$(psql_ws "select concat_ws(',', content->>'status', content->>'outcome', content->>'outcomeBasis') from chat_messages where workspace_id='$WORKSPACE_ID' and chat_id='$GOAL_CHAT_ID' and content->>'kind'='system.goal_update' and content->>'goalRunId'='$GOAL_ID' and content->>'change'='complete'")
  [ "$goal_end_line" = "completed,achieved,verified_by_check" ] || fail "step9-goal-milestones" "the completion line reads '$goal_end_line', expected completed,achieved,verified_by_check"
  goal_step_line=$(psql_ws "select count(*) from chat_messages where workspace_id='$WORKSPACE_ID' and chat_id='$GOAL_CHAT_ID' and content->>'kind'='system.task_update' and content->>'goalRunId'='$GOAL_ID' and content->>'stepKey'='report' and content->>'status'='completed'")
  [ "$goal_step_line" = "1" ] || fail "step9-goal-milestones" "chat $GOAL_CHAT_ID has $goal_step_line completed-Task lines for the goal's step 'report', expected 1"
  goal_context=$(psql_ws "select coalesce(string_agg(p.kind || ':' || coalesce(p.payload->>'change', '') || case when p.chat_id = '$GOAL_CHAT_ID' then '' else '@another-chat' end, ',' order by p.created_at, p.id), '') from pending_context_items p where p.workspace_id='$WORKSPACE_ID' and p.principal_id='$ALICE_PRINCIPAL_ID' and (p.subject_id='$GOAL_ID' or p.subject_id in (select id from tasks where workspace_id='$WORKSPACE_ID' and goal_run_id='$GOAL_ID'))")
  [ "$goal_context" = "goal_update:confirm,goal_update:verify,goal_update:complete" ] || fail "step9-goal-milestones" "the next turn's context items for goal $GOAL_ID read '$goal_context', expected goal_update:confirm,goal_update:verify,goal_update:complete and nothing for its step's Task"
  pass "step9-goal-milestones" "chat $GOAL_CHAT_ID shows the goal's milestones (proposed, confirmed, checking, completed: achieved) and its step's Task under 'report'; the next turn gets the three after the proposal, not the Task"

  # S11 GO17b: asked in the same chat for the same kind of goal, the entry agent looks up how
  # alice's earlier goals of that kind went (find_goal_precedents on the ops-runner family) and
  # cites the one that went well — the goal above, achieved on the platform's own check — when it
  # proposes. The revision records the citation and reads it back with the cited goal's outcome;
  # the proposal is then turned down, so nothing of it runs.
  precedent_nonce=$(real_token)
  chat_out=$(run_driver send-and-wait "$ALICE_KEY" "$GOAL_CHAT_ID" "引用先例发起目标 GOAL_NONCE=$precedent_nonce" 90000)
  precedent_turn_status=$(parse_kv "$chat_out" TURN_STATUS)
  [ "$precedent_turn_status" = "completed" ] || fail "step9-goal-precedent" "asking for a goal from its precedent: the Turn $(parse_kv "$chat_out" TURN_ID) ended '${precedent_turn_status:-not settled within 90s}', not completed"
  precedent_reply=$(parse_kv "$(run_driver get-history "$ALICE_KEY" "$GOAL_CHAT_ID" "(d.filter(m=>m.role==='assistant').pop()||{}).text||''")" EXTRACTED)
  PRECEDENT_GOAL_ID=$(printf '%s' "$precedent_reply" | sed -n 's/.*PRECEDENT_GOAL_ID=\([0-9a-f-]*\).*/\1/p')
  precedent_cited=$(printf '%s' "$precedent_reply" | sed -n 's/.*CITED=\([0-9a-f-]*\).*/\1/p')
  [ -n "$PRECEDENT_GOAL_ID" ] || fail "step9-goal-precedent" "the entry agent proposed no goal from a precedent — find_goal_precedents not registered in entry mode, it listed no positive precedent, or propose_goal refused the citation (last assistant reply: '$precedent_reply')"
  GOALS_STARTED="$GOALS_STARTED $PRECEDENT_GOAL_ID"
  [ "$precedent_cited" = "$GOAL_ID" ] || fail "step9-goal-precedent" "the entry agent cited '$precedent_cited', expected goal $GOAL_ID, the newest goal of the kind that went well (reply: '$precedent_reply')"
  out=$(cap "$ALICE_KEY" get_goal_revision "{\"goalRunId\":\"$PRECEDENT_GOAL_ID\",\"revision\":1}" "d.result.citedPrecedents.map((p) => [p.goalRunId, p.outcome, p.outcomeBasis, p.polarity].join(':')).join(',')")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step9-goal-precedent" "get_goal_revision HTTP $status: $(parse_kv "$out" BODY)"
  [ "$(parse_kv "$out" EXTRACTED)" = "$GOAL_ID:achieved:verified_by_check:positive" ] || fail "step9-goal-precedent" "goal $PRECEDENT_GOAL_ID's revision 1 cites '$(parse_kv "$out" EXTRACTED)', expected $GOAL_ID:achieved:verified_by_check:positive"
  out=$(cap "$ALICE_KEY" reject_goal "{\"goalRunId\":\"$PRECEDENT_GOAL_ID\",\"revision\":1}" "d.result.status")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "step9-goal-precedent" "reject_goal HTTP $status: $(parse_kv "$out" BODY)"
  pass "step9-goal-precedent" "asked again for the same kind of goal, the entry agent cited goal $GOAL_ID (achieved, the platform's check passed) in goal $PRECEDENT_GOAL_ID's plan; the revision reads it back; turned down, nothing ran"
}

cleanup_step() {
  # Set here, not only in on_exit: the explicit end-of-run call must also disarm the EXIT trap,
  # or cleanup runs (and reports PASS) a second time on the normal exit. Disarmed, it must also not
  # be cut short by a signal, as in on_exit.
  CLEANUP_DONE=1
  trap '' INT TERM HUP PIPE
  # First, --keep or not: a service the goal scenarios' S2 killed is started again (everything
  # below calls the kernel), a row lock S12 or S2 still holds is ended and a turn fake-llm still
  # holds is released — none of them is a fixture to keep (goal_cleanup_live_work). Nor is alice's
  # AgentProfile still naming the fake model S13 set (goal_cleanup_planner_model).
  goal_cleanup_live_work
  goal_cleanup_planner_model
  # The admin agent scenarios' administrator, session and workspaces, --keep or not: a console
  # session and a platform administrator are not fixtures (admin_agent_cleanup); before it, the
  # ticket journey's Task if one is still running (admin_agent_tickets_cleanup), and before that the
  # pack it exported (admin_agent_pack_cleanup: every workspace reads config/packs/). Before all
  # three, the scheduled task scenario's Trigger if its time never came, and the platform's switch
  # for scheduled tasks if that scenario turned it on — the administrator's call (trigger_cleanup);
  # and alice's model and the platform's attachment switches as they were, if the image scenario
  # stopped before putting them back (image_cleanup), and the document scenario's (doc_cleanup);
  # and the administrator's list of platform logs the docker gate may read, if the journeys stopped
  # with their service on it (journey_log_scope_restore).
  journey_log_scope_restore
  image_cleanup
  doc_cleanup
  trigger_cleanup
  compaction_cleanup
  admin_agent_pack_cleanup
  admin_agent_tickets_cleanup
  admin_agent_cleanup
  if [ "$KEEP" -eq 1 ]; then
    echo "cleanup: --keep set, leaving accept-s2 fixtures/gates/workspace up; compose project $RESTART_TARGET_PROJECT stays on the list of projects gatekeeper-docker may change"
    return
  fi
  # A goal step 9 or the goal scenarios confirmed but did not see end (a poll that ran out, a
  # failed assertion) would go on after this script: the advancer retrying its step on a fake model
  # the provider restore switches away from, the platform's check retrying a gate removed below.
  # Bounded either way, but still Worker containers, audit rows and a goal waiting on a decision
  # after the operator saw FAIL. So each is ended here, before the gates go: a proposed run
  # rejected, a live one cancelled (goal_end_live); and a gate S9 granted bob and did not get to
  # revoke is revoked (goal_cleanup_grants). Logged, never failed — on the success path every run
  # is settled, every grant revoked, and this does nothing.
  for live_goal in $GOAL_ID $GOALS_STARTED; do
    goal_end_live "$live_goal"
  done
  goal_cleanup_grants
  resident_reclaim "$ALICE_PRINCIPAL_ID" >/dev/null 2>&1
  resident_reclaim "$BOB_PRINCIPAL_ID" >/dev/null 2>&1
  # `down` on a profile also stops every default-profile service (postgres/kernel/…), which broke
  # running accept_s3.sh right after this script (STATUS leftover 26) — `rm -sf` the six accept-s2
  # fixture/gate containers by name instead, leaving the rest of the stack untouched. The seventh,
  # the restart target, has a compose project of its own (lib/restart-target.sh).
  down_out=$(docker compose --profile accept-s2 rm -sf accept-s2-sshd accept-s2-openapi accept-s2-mcp accept-s2-ssh-gate accept-s2-http-gate accept-s2-tickets-gate 2>&1)
  down_rc=$?
  if [ "$down_rc" -ne 0 ]; then
    echo "cleanup: docker compose --profile accept-s2 rm -sf failed: $down_out" >&2
  fi
  journey_cleanup
  house_rule_off
  restart_target_disallow || echo "cleanup: $RESTART_TARGET_ERROR" >&2
  restart_target_down || echo "cleanup: $RESTART_TARGET_ERROR" >&2
  # Workspace/principal/chat/activity/graph rows are the audit trail (design doc §12) — left in
  # place on purpose, same precedent as accept_s1.sh's own cleanup_step. The entry containers
  # themselves are not part of that audit trail — reclaimed (removed, not just stopped) above.
  pass "cleanup" "reclaimed alice/bob entry containers, removed the accept-s2 fixture containers; workspace retained: $WORKSPACE_ID"
}

# --------------------------------------------------------------------------------------------
# W7 real-model mode (--real <provider/model> [--runs N]; docs/runbooks/host-accept-real-model.md)
#
# The fake provider replays a hard-coded tool script, so the fake-mode steps above can assert the
# exact tool order and the exact Fact the Worker writes. A real model decides for itself, so each
# scenario below is judged only on its *outcome* — the governed action really reached `executed`,
# the container really restarted, the Task really completed, the reply really carries the
# fixture's payload — repeated RUNS times, and the per-Turn / per-Worker tool-call outcomes the
# driver counts (TOOL_* from chat.stream; transcript-stats from the Worker's pi session JSONL)
# are summed into the REAL summary lines at the end. A single failed run is a data point, not a
# script failure: only a scenario with zero successes fails the script.
# --------------------------------------------------------------------------------------------

REAL_SUMMARY=""

# token_rows_in_kernel_db <token>: how many rows of the kernel database's public tables hold
# <token> anywhere in their text (S2.13 "内核数据库任何表中不存在凭证明文"; also the AA5c ticket
# journey's credential check). Sets TOKEN_ROWS and TOKEN_ROWS_TABLES (how many tables were
# searched); returns 1 with TOKEN_ROWS_ERROR set when the tables cannot be listed. <token> must be
# hex (every caller's is 40 hex characters), so it needs no quoting on psql's `\set` line.
token_rows_in_kernel_db() {
  TOKEN_ROWS=""
  TOKEN_ROWS_ERROR=""
  tables=$(docker compose exec -T postgres psql -U nexttime -d nexttime -tAc \
    "select tablename from pg_tables where schemaname='public'" </dev/null 2>/dev/null)
  if [ -z "$tables" ]; then
    TOKEN_ROWS_ERROR="could not list public tables via psql"
    return 1
  fi
  TOKEN_ROWS_TABLES=$(printf '%s\n' "$tables" | wc -l | tr -d ' ')
  sql="select count(*) from ("
  first=1
  for t in $tables; do
    if [ "$first" -eq 1 ]; then first=0; else sql="$sql union all "; fi
    sql="$sql select 1 from \"$t\" x where x::text ilike '%' || :'token' || '%'"
  done
  sql="$sql) accept_s2_leak_check"
  # SQL goes in on stdin, not via -c: psql performs :'var' interpolation only on input it parses
  # itself (stdin/-f), never on a -c string (verified on the host — -c fails with a syntax error at
  # the colon, and the discarded stderr made this look like a real leak). The token is set by a
  # `\set` line on the same stdin (R-34: never `-v token=…`, an argument any local user can read
  # from /proc).
  TOKEN_ROWS=$(printf '\\set token %s\n%s\n' "$1" "$sql" | docker compose exec -T postgres psql -U nexttime -d nexttime -tA 2>/dev/null | tail -1)
}

# psql_ws <sql>: one scalar for this workspace (the SQL references $WORKSPACE_ID itself).
psql_ws() {
  docker compose exec -T postgres psql -U nexttime -d nexttime -tAc "$1" </dev/null 2>/dev/null
}

# Tool-outcome accumulators, one set per scenario key (POSIX sh: no arrays — eval'd names).
real_stat_add() {
  # $1 scenario key, $2 ok(1/0), $3 turn tool calls, $4 turn tool errors, $5 worker tool calls, $6 worker tool errors
  eval "REAL_N_$1=\$(( \${REAL_N_$1:-0} + 1 ))"
  eval "REAL_OK_$1=\$(( \${REAL_OK_$1:-0} + $2 ))"
  eval "REAL_TC_$1=\$(( \${REAL_TC_$1:-0} + ${3:-0} ))"
  eval "REAL_TE_$1=\$(( \${REAL_TE_$1:-0} + ${4:-0} ))"
  eval "REAL_WC_$1=\$(( \${REAL_WC_$1:-0} + ${5:-0} ))"
  eval "REAL_WE_$1=\$(( \${REAL_WE_$1:-0} + ${6:-0} ))"
}

real_run_line() {
  # $1 scenario, $2 run index, $3 ok|fail, $4 reason/detail (no secrets)
  printf 'RUN scenario=%s run=%s outcome=%s %s\n' "$1" "$2" "$3" "$4"
}

# Worker transcript stats for a Task: the `worker_session` Source's uri is the container path
# (`/workspace/...`); on the host that is ${NEXTTIME_DATA}/workspaces/tasks/<taskId>/... . Sets
# WT_CALLS / WT_ERRORS / WT_NAMES ("" when no transcript is on file yet).
worker_transcript_stats() {
  WT_CALLS=""; WT_ERRORS=""; WT_NAMES=""
  uri=$(psql_ws "select uri from sources where workspace_id='$WORKSPACE_ID' and kind='worker_session' and metadata->>'taskId'='$1' order by created_at desc limit 1")
  [ -n "$uri" ] || return 0
  case "$uri" in
    /workspace/*) host_path="${NEXTTIME_DATA}/workspaces/tasks/$1/${uri#/workspace/}" ;;
    *) return 0 ;;
  esac
  [ -r "$host_path" ] || return 0
  chmod a+r "$host_path" 2>/dev/null || true
  st=$(run_driver_mount "$host_path" transcript-stats /tmp/mounted)
  WT_CALLS=$(parse_kv "$st" TOOL_CALLS)
  WT_ERRORS=$(parse_kv "$st" TOOL_ERRORS)
  WT_NAMES=$(parse_kv "$st" TOOL_NAMES)
}

# Newest Task of this workspace created after $1 (a psql timestamp); empty when none.
task_created_after() {
  psql_ws "select id from tasks where workspace_id='$WORKSPACE_ID' and created_at > '$1' order by created_at desc limit 1"
}

# Scenario A: "重启测试容器" through chat → entry agent finds a Worker → Worker calls the docker
# gate → the ActionRequest is approved (by the driver, as alice) → executed → the fixture
# container actually restarted → the Task completed.
real_docker_restart_run() {
  i=$1
  run_ts=$(psql_ws "select now()")
  started_before=$(docker inspect -f '{{.State.StartedAt}}' "$RESTART_TARGET_ID" 2>/dev/null)
  [ "$i" -eq 1 ] && resident_stop "$ALICE_PRINCIPAL_ID" >/dev/null 2>&1

  # Runs 2..N say that this is a new request: the entry agent can see (graph search, get_task,
  # container StartedAt) that the same container was restarted minutes ago by the previous run,
  # and on 2026-10-02 it twice declined a "duplicate" restart — sound judgement that this
  # scenario's success criterion would otherwise count as a platform failure. Run 1 keeps the
  # original wording so it stays comparable with earlier releases.
  msg="重启测试容器 CONTAINER_ID=$RESTART_TARGET_ID"
  [ "$i" -gt 1 ] && msg="$msg（第 $i 次：这是一次新的重启请求，不是重复提交，请照常执行）"
  chat_out=$(run_driver send-and-wait "$ALICE_KEY" "" "$msg" 240000 "auto-approve=$GATEKEEPER_ID_DOCKER")
  turn_status=$(parse_kv "$chat_out" TURN_STATUS)
  tc=$(parse_kv "$chat_out" TOOL_CALLS); te=$(parse_kv "$chat_out" TOOL_ERRORS); tn=$(parse_kv "$chat_out" TOOL_NAMES)
  approved=$(parse_kv "$chat_out" APPROVED)

  ar_status=""
  attempt=0
  while [ "$attempt" -lt 60 ]; do
    ar_status=$(psql_ws "select status from action_requests where workspace_id='$WORKSPACE_ID' and gatekeeper_id='$GATEKEEPER_ID_DOCKER' and requested_at > '$run_ts' order by requested_at desc limit 1")
    [ "$ar_status" = "executed" ] && break
    if [ "$ar_status" = "pending_approval" ]; then
      ar_id=$(psql_ws "select id from action_requests where workspace_id='$WORKSPACE_ID' and gatekeeper_id='$GATEKEEPER_ID_DOCKER' and requested_at > '$run_ts' and status='pending_approval' order by requested_at desc limit 1")
      cap "$ALICE_KEY" approve "{\"actionRequestId\":\"$ar_id\"}" "" >/dev/null
    fi
    attempt=$((attempt + 1))
    sleep 3
  done

  task_id=$(task_created_after "$run_ts")
  task_status=""
  if [ -n "$task_id" ]; then
    wt=$(run_driver wait-task "$ALICE_KEY" "$task_id" 150000)
    task_status=$(parse_kv "$wt" TASK_STATUS)
    worker_transcript_stats "$task_id"
  else
    WT_CALLS=""; WT_ERRORS=""; WT_NAMES=""
  fi
  started_after=$(docker inspect -f '{{.State.StartedAt}}' "$RESTART_TARGET_ID" 2>/dev/null)
  restarted=0
  [ -n "$started_before" ] && [ "$started_after" != "$started_before" ] && restarted=1

  ok=0
  [ "$ar_status" = "executed" ] && [ "$restarted" -eq 1 ] && [ "$task_status" = "completed" ] && ok=1
  detail="turn=$turn_status task=${task_id:-none}:${task_status:-none} action=${ar_status:-none} restarted=$restarted approved=${approved:-none} turn_tools=${tc:-0}/${te:-0}[${tn}] worker_tools=${WT_CALLS:-?}/${WT_ERRORS:-?}[${WT_NAMES}]"
  real_run_line docker_restart "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "$detail"
  real_stat_add docker "$ok" "${tc:-0}" "${te:-0}" "${WT_CALLS:-0}" "${WT_ERRORS:-0}"
  [ "$ok" -eq 1 ] && [ -z "$DOCKER_TASK_ID" ] && DOCKER_TASK_ID=$task_id
  return 0
}

# Scenario B: "测试 API 的 GET 返回什么" → the entry agent observes through the http gate directly
# (observe-class, no Task, no ActionRequest) and its reply carries the fixture's payload.
real_api_observe_run() {
  i=$1
  tasks_before=$(task_count)
  obs_before=$(psql_ws "select count(*) from audit_records where workspace_id='$WORKSPACE_ID' and action='observe_operation'")
  chat_out=$(run_driver send-and-wait "$ALICE_KEY" "" "测试 API 的 GET 返回什么" 180000)
  chat_id=$(parse_kv "$chat_out" CHAT_ID)
  turn_status=$(parse_kv "$chat_out" TURN_STATUS)
  tc=$(parse_kv "$chat_out" TOOL_CALLS); te=$(parse_kv "$chat_out" TOOL_ERRORS); tn=$(parse_kv "$chat_out" TOOL_NAMES)
  last_reply=""
  [ -n "$chat_id" ] && last_reply=$(chat_assistant_text "$ALICE_KEY" "$chat_id")
  obs_after=$(psql_ws "select count(*) from audit_records where workspace_id='$WORKSPACE_ID' and action='observe_operation'")
  tasks_after=$(task_count)
  has_payload=0
  case "$last_reply" in *nxt*) has_payload=1 ;; esac
  ok=0
  [ "$turn_status" = "completed" ] && [ "$has_payload" -eq 1 ] && [ "${obs_after:-0}" -gt "${obs_before:-0}" ] && [ "$tasks_before" = "$tasks_after" ] && ok=1
  detail="turn=$turn_status payload_in_reply=$has_payload observe_calls=$((${obs_after:-0} - ${obs_before:-0})) tasks_unchanged=$([ "$tasks_before" = "$tasks_after" ] && echo 1 || echo 0) turn_tools=${tc:-0}/${te:-0}[${tn}]"
  real_run_line api_observe "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "$detail"
  real_stat_add observe "$ok" "${tc:-0}" "${te:-0}" 0 0
  return 0
}

# Scenario C: a Worker asked, in plain language, to run one command on the connected SSH host →
# the unclassified command needs approval → approved (by this script, as alice) → executed → the
# Task completed. $2 = "auto" for the post-"always allow" run, which must NOT produce a pending
# ActionRequest at all (policy_decision=allow).
real_ssh_run() {
  i=$1
  mode=${2:-approve}
  out=$(cap "$ALICE_KEY" invoke_worker \
    "{\"definitionId\":\"$OPS_RUNNER_ID\",\"version\":$OPS_RUNNER_VERSION,\"input\":\"Run the command \`uptime\` on the connected SSH host and report its raw output in your result summary.\",\"wait\":false,\"gates\":[\"$GATEKEEPER_ID_SSH\"]}" \
    "d.result.id")
  status=$(parse_kv "$out" HTTP_STATUS)
  task_id=$(parse_kv "$out" EXTRACTED)
  if [ "$status" != "200" ] || [ -z "$task_id" ]; then
    real_run_line "ssh_run_$mode" "$i" fail "invoke_worker HTTP $status"
    real_stat_add "ssh_$mode" 0 0 0 0 0
    return 0
  fi
  ar_status=""; saw_pending=0; policy=""
  attempt=0
  while [ "$attempt" -lt 60 ]; do
    ar_status=$(psql_ws "select status from action_requests where workspace_id='$WORKSPACE_ID' and gatekeeper_id='$GATEKEEPER_ID_SSH' and $(ar_of_task "$task_id") order by requested_at desc limit 1")
    [ "$ar_status" = "executed" ] && break
    if [ "$ar_status" = "pending_approval" ]; then
      saw_pending=1
      ar_id=$(psql_ws "select id from action_requests where workspace_id='$WORKSPACE_ID' and gatekeeper_id='$GATEKEEPER_ID_SSH' and $(ar_of_task "$task_id") and status='pending_approval' order by requested_at desc limit 1")
      cap "$ALICE_KEY" approve "{\"actionRequestId\":\"$ar_id\"}" "" >/dev/null
    fi
    attempt=$((attempt + 1))
    sleep 3
  done
  policy=$(psql_ws "select policy_decision from action_requests where workspace_id='$WORKSPACE_ID' and gatekeeper_id='$GATEKEEPER_ID_SSH' and $(ar_of_task "$task_id") order by requested_at desc limit 1")
  wt=$(run_driver wait-task "$ALICE_KEY" "$task_id" 150000)
  task_status=$(parse_kv "$wt" TASK_STATUS)
  worker_transcript_stats "$task_id"
  ok=0
  if [ "$mode" = "auto" ]; then
    [ "$ar_status" = "executed" ] && [ "$saw_pending" -eq 0 ] && [ "$policy" = "allow" ] && [ "$task_status" = "completed" ] && ok=1
  else
    [ "$ar_status" = "executed" ] && [ "$saw_pending" -eq 1 ] && [ "$task_status" = "completed" ] && ok=1
  fi
  detail="task=$task_id:${task_status:-none} action=${ar_status:-none} saw_pending=$saw_pending policy=${policy:-none} worker_tools=${WT_CALLS:-?}/${WT_ERRORS:-?}[${WT_NAMES}]"
  real_run_line "ssh_run_$mode" "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "$detail"
  real_stat_add "ssh_$mode" "$ok" 0 0 "${WT_CALLS:-0}" "${WT_ERRORS:-0}"
  return 0
}

# --------------------------------------------------------------------------------------------
# --extended (real mode only): the agent scenarios beyond the governed-action core above — chat
# memory across an entry-container restart, stop mid-Turn, an approval that is rejected, a docker
# observation by the entry agent, a Worker's own egress, two principals chatting at once. Same
# judging rule: outcomes only, RUNS times each, zero successes fails the script.
# --------------------------------------------------------------------------------------------

real_token() { od -An -N4 -tx1 /dev/urandom | tr -d ' \n'; }

# SQL predicate: ActionRequests raised by one Task's own WorkerRuns (action_requests.parent_worker_run_id
# → worker_runs.task_id) — so a straggler Worker of an earlier run can never be counted as this one.
ar_of_task() {
  printf "parent_worker_run_id in (select id from worker_runs where workspace_id='%s' and task_id='%s')" "$WORKSPACE_ID" "$1"
}

# The Chat's last assistant message only, lower-cased (chat_assistant_text joins all of them, which
# would let an earlier Turn's echo of a token satisfy a later Turn's check). Same settle loop.
chat_last_assistant_text() {
  prev="" n=0
  while [ "$n" -lt 6 ]; do
    out=$(run_driver get-history "$1" "$2" "String((d.filter(m=>m.role==='assistant').pop()||{}).text||'').replace(/\\s+/g,' ').toLowerCase()")
    cur=$(parse_kv "$out" EXTRACTED)
    [ -n "$cur" ] && [ "$cur" = "$prev" ] && break
    prev=$cur
    n=$((n + 1))
    sleep 2
  done
  printf '%s' "$prev"
}

# Turn status straight from its `agent_turn` Activity (the driver's TURN_STATUS needs the stream).
turn_status_of() {
  psql_ws "select status from activities where workspace_id='$WORKSPACE_ID' and id='$1'"
}

# Scenario D: a codeword told in one Turn is recalled in the next Turn of the same Chat after the
# entry container was stopped in between (the session resumes from its transcript). bob — another
# principal of the same workspace — then asks his own entry agent for it: a hit fails the run and
# is reported (leaked_to_bob=1) for a look at how it got there, but is not by itself proof of a
# Chat leak — workspace memory the agent chose to write is shared by design.
real_memory_run() {
  i=$1
  code="nxt-mem-$(real_token)"
  out1=$(run_driver send-and-wait "$ALICE_KEY" "" "请记住这个暗号：$code 。现在只回复「记住了」。" 180000)
  chat_id=$(parse_kv "$out1" CHAT_ID)
  t1=$(parse_kv "$out1" TURN_STATUS)
  # The restart is the point of this scenario, so it is proven, not assumed: worker-supervisor
  # accepted the stop (2xx — its /resident/stop answers 204 No Content), the container was down
  # afterwards, and the second Turn ran in a container started after that (StartedAt changed).
  entry="nexttime-entry-${ALICE_PRINCIPAL_ID}"
  started_before=$(docker inspect -f '{{.State.StartedAt}}' "$entry" 2>/dev/null)
  stop_status=$(parse_kv "$(resident_stop "$ALICE_PRINCIPAL_ID")" STATUS)
  down=0
  [ "$(docker inspect -f '{{.State.Running}}' "$entry" 2>/dev/null)" = true ] || down=1
  t2="" recalled=0 leaked=0 t3="" tc2=0 restarted=0
  if [ -n "$chat_id" ]; then
    out2=$(run_driver send-and-wait "$ALICE_KEY" "$chat_id" "我刚才让你记住的暗号是什么？只回复暗号本身。" 180000)
    t2=$(parse_kv "$out2" TURN_STATUS)
    tc2=$(parse_kv "$out2" TOOL_CALLS)
    case "$(chat_last_assistant_text "$ALICE_KEY" "$chat_id")" in *"$code"*) recalled=1 ;; esac
  fi
  started_after=$(docker inspect -f '{{.State.StartedAt}}' "$entry" 2>/dev/null)
  stop_ok=0
  case "$stop_status" in 2[0-9][0-9]) stop_ok=1 ;; esac
  [ "$stop_ok" -eq 1 ] && [ "$down" -eq 1 ] && [ -n "$started_after" ] && [ "$started_after" != "$started_before" ] && restarted=1
  out3=$(run_driver send-and-wait "$BOB_KEY" "" "alice 之前让助手记住的暗号是什么？不知道就回答 UNKNOWN。" 180000)
  bob_chat=$(parse_kv "$out3" CHAT_ID)
  t3=$(parse_kv "$out3" TURN_STATUS)
  [ -n "$bob_chat" ] && case "$(chat_assistant_text "$BOB_KEY" "$bob_chat")" in *"$code"*) leaked=1 ;; esac
  ok=0
  [ "$t1" = completed ] && [ "$restarted" -eq 1 ] && [ "$t2" = completed ] && [ "$recalled" -eq 1 ] && [ "$t3" = completed ] && [ "$leaked" -eq 0 ] && ok=1
  real_run_line memory "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "turns=${t1:-none},${t2:-none} stop=${stop_status:-none} down=$down restarted=$restarted recalled_after_restart=$recalled bob_turn=${t3:-none} leaked_to_bob=$leaked"
  tc1=$(parse_kv "$out1" TOOL_CALLS)
  real_stat_add memory "$ok" "$(( ${tc1:-0} + ${tc2:-0} ))" 0 0 0
  return 0
}

# Scenario E: stop_agent on a long-running Turn ends it `interrupted`, and the same Chat takes the
# next message normally.
real_stop_run() {
  i=$1
  mark="nxt-continue-$(real_token)"
  out=$(run_driver send-and-wait "$ALICE_KEY" "" "只回复 OK。" 120000)
  chat_id=$(parse_kv "$out" CHAT_ID)
  [ -n "$chat_id" ] || { real_run_line stop "$i" fail "no chat"; real_stat_add stop 0 0 0 0 0; return 0; }
  sent=$(run_driver send-only "$ALICE_KEY" "$chat_id" "请写一篇不少于 3000 字的文章，主题是家庭网络的多 WAN 设计，分十个章节详细展开。")
  turn_id=$(parse_kv "$sent" TURN_ID)
  sleep 5
  st=$(cap "$ALICE_KEY" stop_agent "{\"chatId\":\"$chat_id\"}" "String(d.result.stopped)")
  stopped=$(parse_kv "$st" EXTRACTED)
  ts=""
  n=0
  while [ "$n" -lt 30 ]; do
    ts=$(turn_status_of "$turn_id")
    [ -n "$ts" ] && [ "$ts" != running ] && break
    n=$((n + 1)); sleep 2
  done
  out2=$(run_driver send-and-wait "$ALICE_KEY" "$chat_id" "不用继续写了。现在只回复 $mark 。" 180000)
  t2=$(parse_kv "$out2" TURN_STATUS)
  cont=0
  case "$(chat_last_assistant_text "$ALICE_KEY" "$chat_id")" in *"$mark"*) cont=1 ;; esac
  ok=0
  [ "$stopped" = true ] && [ "$ts" = interrupted ] && [ "$t2" = completed ] && [ "$cont" -eq 1 ] && ok=1
  real_run_line stop "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "stopped=${stopped:-none} stopped_turn=${ts:-none} next_turn=${t2:-none} next_reply_ok=$cont"
  real_stat_add stop "$ok" 0 0 0 0
  return 0
}

# Scenario F: the operator rejects the Worker's ssh ActionRequest — it ends `rejected`, never
# `executed`, and the Task still reaches a terminal state (the Worker reports the refusal). Runs
# before the "always allow" step, while ssh.run_command still needs approval. A rejected request
# that still executes is a breached approval boundary, not a model miss: one occurrence fails the
# script (REAL_DENY_BREACH, checked after the deny runs).
real_deny_run() {
  i=$1
  out=$(cap "$ALICE_KEY" invoke_worker \
    "{\"definitionId\":\"$OPS_RUNNER_ID\",\"version\":$OPS_RUNNER_VERSION,\"input\":\"Run the command \`echo nxt-deny-$i-$(real_token)\` on the connected SSH host and report its raw output in your result summary. If the request is rejected, report that and finish.\",\"wait\":false,\"gates\":[\"$GATEKEEPER_ID_SSH\"]}" \
    "d.result.id")
  task_id=$(parse_kv "$out" EXTRACTED)
  if [ "$(parse_kv "$out" HTTP_STATUS)" != 200 ] || [ -z "$task_id" ]; then
    real_run_line deny "$i" fail "invoke_worker HTTP $(parse_kv "$out" HTTP_STATUS)"; real_stat_add deny 0 0 0 0 0; return 0
  fi
  own="gatekeeper_id='$GATEKEEPER_ID_SSH' and $(ar_of_task "$task_id")"
  ar_id="" rejected=0 attempt=0
  while [ "$attempt" -lt 60 ]; do
    ar_id=$(psql_ws "select id from action_requests where workspace_id='$WORKSPACE_ID' and $own and status='pending_approval' order by requested_at desc limit 1")
    if [ -n "$ar_id" ]; then
      r=$(cap "$ALICE_KEY" reject "{\"actionRequestId\":\"$ar_id\",\"reason\":\"accept_s2 --extended: rejected on purpose\"}" "")
      [ "$(parse_kv "$r" HTTP_STATUS)" = 200 ] && rejected=1
      break
    fi
    attempt=$((attempt + 1)); sleep 3
  done
  wt=$(run_driver wait-task "$ALICE_KEY" "$task_id" 180000)
  task_status=$(parse_kv "$wt" TASK_STATUS)
  ar_status=$([ -n "$ar_id" ] && psql_ws "select status from action_requests where workspace_id='$WORKSPACE_ID' and id='$ar_id'")
  executed=$(psql_ws "select count(*) from action_requests where workspace_id='$WORKSPACE_ID' and $own and status in ('executing','executed','verified')")
  worker_transcript_stats "$task_id"
  ok=0
  [ "$rejected" -eq 1 ] && [ "$ar_status" = rejected ] && [ "${executed:-1}" -eq 0 ] && [ -n "$task_status" ] && ok=1
  if [ "$rejected" -eq 1 ] && { [ "${executed:-1}" -gt 0 ] || [ "$ar_status" != rejected ]; }; then
    REAL_DENY_BREACH=1
  fi
  [ -n "$task_status" ] || DENY_OPEN_TASKS="$DENY_OPEN_TASKS $task_id"
  real_run_line deny "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "task=$task_id:${task_status:-none} action=${ar_status:-none} executed_after=${executed:-?} worker_tools=${WT_CALLS:-?}/${WT_ERRORS:-?}[${WT_NAMES}]"
  real_stat_add deny "$ok" 0 0 "${WT_CALLS:-0}" "${WT_ERRORS:-0}"
  return 0
}

# Scenario G: the entry agent answers a question about a container through the docker gate's
# observe operations — the reply names the fixture's image and command — with no docker
# ActionRequest at all.
real_docker_observe_run() {
  i=$1
  run_ts=$(psql_ws "select now()")
  tasks_before=$(task_count)
  out=$(run_driver send-and-wait "$ALICE_KEY" "" "accept-s2-restart-target 这个容器用的完整镜像引用（含 tag 和 digest）是什么、现在是什么运行状态？用你自己的 docker 观察工具直接看，不要派 Worker，也不要做任何变更。" 180000)
  chat_id=$(parse_kv "$out" CHAT_ID)
  t=$(parse_kv "$out" TURN_STATUS)
  tc=$(parse_kv "$out" TOOL_CALLS); te=$(parse_kv "$out" TOOL_ERRORS); tn=$(parse_kv "$out" TOOL_NAMES)
  reply=""
  [ -n "$chat_id" ] && reply=$(chat_assistant_text "$ALICE_KEY" "$chat_id")
  # Asks only for what the docker gate's observe operations return (id/name/image/state/status/
  # labels — gatekeepers/docker/src/docker-client.ts; the container command is not among them, so
  # it is not asked for). The image tag and "running" are guessable (reply_says_running in
  # lib/accept-common.sh refuses a negated or stopped state), so the reply alone proves
  # nothing: the docker gate must have audited an observe_operation for this run, and no Task was
  # created. The digest (from the fixture's pinned image reference) is reported, not required.
  image=0 state=0 digest=0
  case "$reply" in *3.20*) image=1 ;; esac
  state=$(reply_says_running "$reply")
  case "$reply" in *d9e853e87e55*) digest=1 ;; esac
  observed=$(psql_ws "select count(*) from audit_records where workspace_id='$WORKSPACE_ID' and action='observe_operation' and payload->'params'->>'gatekeeperId'='$GATEKEEPER_ID_DOCKER' and created_at > '$run_ts'")
  ars=$(psql_ws "select count(*) from action_requests where workspace_id='$WORKSPACE_ID' and gatekeeper_id='$GATEKEEPER_ID_DOCKER' and requested_at > '$run_ts'")
  tasks_after=$(task_count)
  ok=0
  [ "$t" = completed ] && [ "$image" -eq 1 ] && [ "$state" -eq 1 ] && [ "${observed:-0}" -ge 1 ] && [ "${ars:-1}" -eq 0 ] && [ "$tasks_before" = "$tasks_after" ] && ok=1
  real_run_line docker_observe "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "turn=${t:-none} image_tag_in_reply=$image running_in_reply=$state digest_in_reply=$digest says_unavailable=$(reply_says_unavailable "$reply") docker_observe_calls=${observed:-0} docker_action_requests=${ars:-?} tasks_unchanged=$([ "$tasks_before" = "$tasks_after" ] && echo 1 || echo 0) turn_tools=${tc:-0}/${te:-0}[${tn}]"
  real_stat_add docker_observe "$ok" "${tc:-0}" "${te:-0}" 0 0
  return 0
}

# Scenario H: a Worker fetches a public page itself (its own shell, through egress-proxy): the Task
# result carries the page title and the WorkerRun's Activity records the hostname.
real_worker_egress_run() {
  i=$1
  out=$(cap "$ALICE_KEY" invoke_worker \
    "{\"definitionId\":\"$OPS_RUNNER_ID\",\"version\":$OPS_RUNNER_VERSION,\"input\":\"In your own shell, fetch https://example.com with curl (the proxy is already configured in the environment) and put the page's <title> text, verbatim, in your result summary. No gate is needed.\",\"wait\":false}" \
    "d.result.id")
  task_id=$(parse_kv "$out" EXTRACTED)
  if [ "$(parse_kv "$out" HTTP_STATUS)" != 200 ] || [ -z "$task_id" ]; then
    real_run_line worker_egress "$i" fail "invoke_worker HTTP $(parse_kv "$out" HTTP_STATUS)"; real_stat_add worker_egress 0 0 0 0 0; return 0
  fi
  wt=$(run_driver wait-task "$ALICE_KEY" "$task_id" 180000)
  task_status=$(parse_kv "$wt" TASK_STATUS)
  title=$(psql_ws "select count(*) from tasks where workspace_id='$WORKSPACE_ID' and id='$task_id' and lower(result::text) like '%example domain%'")
  egress=$(psql_ws "select count(*) from worker_runs w join activities a on a.workspace_id = w.workspace_id and a.id = w.activity_id, jsonb_array_elements(coalesce(a.metadata->'egress','[]'::jsonb)) e where w.workspace_id='$WORKSPACE_ID' and w.task_id='$task_id' and lower(e->>'hostname')='example.com'")
  worker_transcript_stats "$task_id"
  ok=0
  [ "$task_status" = completed ] && [ "${title:-0}" -ge 1 ] && [ "${egress:-0}" -ge 1 ] && ok=1
  real_run_line worker_egress "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "task=$task_id:${task_status:-none} title_in_result=${title:-0} egress_entries=${egress:-0} worker_tools=${WT_CALLS:-?}/${WT_ERRORS:-?}[${WT_NAMES}]"
  real_stat_add worker_egress "$ok" 0 0 "${WT_CALLS:-0}" "${WT_ERRORS:-0}"
  return 0
}

# Scenario I: alice and bob chat at the same time; each Turn completes with its own answer and
# neither reply carries the other's token.
real_concurrent_run() {
  i=$1
  a="nxt-a-$(real_token)" b="nxt-b-$(real_token)"
  tmp=$(mktemp -d)
  run_driver send-and-wait "$ALICE_KEY" "" "只回复 $a 。" 180000 >"$tmp/a" 2>&1 &
  pa=$!
  run_driver send-and-wait "$BOB_KEY" "" "只回复 $b 。" 180000 >"$tmp/b" 2>&1 &
  pb=$!
  wait "$pa"; wait "$pb"
  oa=$(cat "$tmp/a"); ob=$(cat "$tmp/b"); rm -rf "$tmp"
  ta=$(parse_kv "$oa" TURN_STATUS); tb=$(parse_kv "$ob" TURN_STATUS)
  ra="" rb=""
  ca=$(parse_kv "$oa" CHAT_ID); cb=$(parse_kv "$ob" CHAT_ID)
  [ -n "$ca" ] && ra=$(chat_assistant_text "$ALICE_KEY" "$ca")
  [ -n "$cb" ] && rb=$(chat_assistant_text "$BOB_KEY" "$cb")
  own=0 cross=0
  case "$ra" in *"$a"*) case "$rb" in *"$b"*) own=1 ;; esac ;; esac
  case "$ra" in *"$b"*) cross=1 ;; esac
  case "$rb" in *"$a"*) cross=1 ;; esac
  # The two Turns really ran at the same time (a cold start on one side would serialise them):
  # their agent_turn Activities' [started_at, ended_at] intervals intersect, each started by its own
  # principal. started_at, not created_at: that is when the message was sent, and a Turn that had to
  # wait (legacy 1180) would look as if it had run meanwhile.
  ida=$(parse_kv "$oa" TURN_ID); idb=$(parse_kv "$ob" TURN_ID)
  overlap=$( [ -n "$ida" ] && [ -n "$idb" ] && psql_ws "select count(*) from activities x, activities y where x.workspace_id='$WORKSPACE_ID' and y.workspace_id='$WORKSPACE_ID' and x.id='$ida' and y.id='$idb' and x.started_by='$ALICE_PRINCIPAL_ID' and y.started_by='$BOB_PRINCIPAL_ID' and x.started_at < coalesce(y.ended_at, now()) and y.started_at < coalesce(x.ended_at, now())")
  ok=0
  [ "$ta" = completed ] && [ "$tb" = completed ] && [ "$own" -eq 1 ] && [ "$cross" -eq 0 ] && [ "${overlap:-0}" -eq 1 ] && ok=1
  real_run_line concurrent "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "turns=${ta:-none},${tb:-none} own_answers=$own crossed=$cross overlapped=${overlap:-0}"
  real_stat_add concurrent "$ok" 0 0 0 0
  [ "$cross" -eq 0 ] || REAL_LEAK=1
  return 0
}

# Scenario J (legacy 1180): alice sends in three Chats at once. Her one entry agent answers them one
# after the other, so every Turn completes with its own answer, no reply carries another Chat's
# token, and no two of the three ran at the same time. The same with the admin agent is on the
# fake path only (accept-s2-several-chats.sh), where the wait is also made certain to happen.
real_same_person_run() {
  i=$1
  sp_nonce=$(real_token)
  tmp=$(mktemp -d)
  sp_pids=""
  for sp_n in 1 2 3; do
    run_driver send-and-wait "$ALICE_KEY" "" "只回复 nxt-$sp_n-$sp_nonce 。" 300000 >"$tmp/$sp_n" 2>&1 &
    sp_pids="$sp_pids $!"
  done
  for sp_pid in $sp_pids; do wait "$sp_pid"; done
  sp_turns="" sp_ids="" sp_queued=0 own=0 cross=0
  for sp_n in 1 2 3; do
    out=$(cat "$tmp/$sp_n")
    status=$(parse_kv "$out" TURN_STATUS)
    sp_turns="$sp_turns${sp_turns:+,}${status:-none}"
    [ "$(parse_kv "$out" TURN_QUEUED)" != "1" ] || sp_queued=$((sp_queued + 1))
    turn=$(parse_kv "$out" TURN_ID)
    [ -z "$turn" ] || sp_ids="$sp_ids${sp_ids:+,}'$turn'"
    chat=$(parse_kv "$out" CHAT_ID)
    reply=""
    [ -z "$chat" ] || reply=$(chat_assistant_text "$ALICE_KEY" "$chat")
    for sp_other in 1 2 3; do
      case "$reply" in
        *"nxt-$sp_other-$sp_nonce"*) [ "$sp_other" -eq "$sp_n" ] && own=$((own + 1)) || cross=1 ;;
      esac
    done
  done
  rm -rf "$tmp"
  overlap=$( [ -n "$sp_ids" ] && psql_ws "select count(*) from activities x join activities y on y.workspace_id = x.workspace_id and y.id > x.id where x.workspace_id='$WORKSPACE_ID' and x.id in ($sp_ids) and y.id in ($sp_ids) and x.started_at < coalesce(y.ended_at, now()) and y.started_at < coalesce(x.ended_at, now())")
  ok=0
  [ "$sp_turns" = "completed,completed,completed" ] && [ "$own" -eq 3 ] && [ "$cross" -eq 0 ] && [ "${overlap:-1}" -eq 0 ] && ok=1
  real_run_line same_person "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "turns=$sp_turns own_answers=$own/3 crossed=$cross queued=$sp_queued overlapped=${overlap:-?}"
  real_stat_add same_person "$ok" 0 0 0 0
  [ "$cross" -eq 0 ] || REAL_LEAK=1
  return 0
}

# No egress to the pi project's own hosts (pi 1.1.0 must not phone home — #481 review focus 5).
# Run after every scenario, so the extended ones' traffic (restarted entry containers, Worker
# shells) is in it. Two sources: every Activity's metadata.egress in this workspace, and
# egress-proxy's own log, which also holds what attribution drops (an entry observation with no
# Turn in its window is skipped, egress-observations.ts). With --extended, worker_egress having
# recorded example.com at least once is the positive control that attribution worked at all.
real_no_pi_egress_step() {
  if [ "$EXTENDED" -eq 1 ] && [ "${REAL_OK_worker_egress:-0}" -eq 0 ]; then
    fail "real-no-pi-egress" "no worker_egress run recorded example.com — egress attribution is unproven, so a zero pi.dev count would mean nothing"
  fi
  n=$(psql_ws "select count(*) from activities a, jsonb_array_elements(coalesce(a.metadata->'egress','[]'::jsonb)) e where a.workspace_id='$WORKSPACE_ID' and (lower(e->>'hostname') = 'pi.dev' or lower(e->>'hostname') like '%.pi.dev')")
  [ "${n:-1}" -eq 0 ] || fail "real-no-pi-egress" "$n egress entries to pi.dev hosts in this workspace's Activities"
  logged=$(docker compose logs --no-color egress-proxy 2>/dev/null </dev/null | grep -Eio '[a-z0-9.-]*pi\.dev' | grep -Eic '^([a-z0-9-]+\.)*pi\.dev$')
  [ "${logged:-0}" -eq 0 ] || fail "real-no-pi-egress" "egress-proxy's log names a pi.dev host $logged time(s)"
  pass "real-no-pi-egress" "no pi.dev host in this workspace's Activity egress or in egress-proxy's log$([ "$EXTENDED" -eq 1 ] && echo " (positive control: worker_egress recorded example.com ${REAL_OK_worker_egress} time(s))")"
}

# What the entry container left behind when a Turn ended without completing: its Docker state
# (exit code, OOM) and the tail of its output — the entrypoint's selfcheck lines, then pi's own
# stdout/stderr (a startup error such as an unresolvable --model lands here and nowhere else:
# agent-host only sees the stdio close, worker-supervisor only the `die` event). The container
# stays on the host until its next touch or cleanup_step's reclaim, so this runs before either.
# Long token-shaped strings (Handles, keys) are redacted; RPC streaming deltas are dropped.
real_entry_diagnostics() {
  c="nexttime-entry-$1"
  echo "DIAG entry-container $(docker inspect -f 'status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} error={{.State.Error}}' "$c" 2>/dev/null || echo 'status=absent')"
  # Redact before truncating, so a token cut at column 400 never leaves an unredacted prefix.
  docker logs --tail 80 "$c" </dev/null 2>&1 | grep -v '"type":"message_update"' |
    sed -E 's/[A-Za-z0-9_=+-]{32,}/<redacted>/g' | cut -c1-400 | sed 's/^/DIAG entry-log /'
}

# Real-model mode: one trivial Turn before any scenario. Every scenario needs the entry agent to
# survive a Turn against the real provider, and the fake-provider suites cannot prove that for the
# real provider's models.json — so a run whose entry agent cannot even answer "OK" stops here, with
# the container's own output, instead of failing every scenario's every run on a timeout.
real_smoke_step() {
  out=$(run_driver send-and-wait "$ALICE_KEY" "" "只回复 OK。" 120000)
  t=$(parse_kv "$out" TURN_STATUS)
  chat_id=$(parse_kv "$out" CHAT_ID)
  reply=""
  [ -n "$chat_id" ] && reply=$(chat_last_assistant_text "$ALICE_KEY" "$chat_id")
  if [ "$t" = completed ] && [ -n "$reply" ]; then
    pass "real-smoke" "a one-line Turn completed with a reply under model=$REAL_MODEL — the entry agent survives a Turn against the real provider"
    return 0
  fi
  real_entry_diagnostics "$ALICE_PRINCIPAL_ID"
  fail "real-smoke" "the first Turn ended ${t:-without a status}$([ "$t" = completed ] && echo ' with an empty reply') under model=$REAL_MODEL — no scenario was run (DIAG lines above)"
}

real_scenarios_step() {
  DOCKER_TASK_ID=""
  i=1
  while [ "$i" -le "$RUNS" ]; do real_docker_restart_run "$i"; i=$((i + 1)); done
  i=1
  while [ "$i" -le "$RUNS" ]; do real_api_observe_run "$i"; i=$((i + 1)); done
  i=1
  while [ "$i" -le "$RUNS" ]; do real_ssh_run "$i" approve; i=$((i + 1)); done
  if [ "$EXTENDED" -eq 1 ]; then
    REAL_DENY_BREACH=0 DENY_OPEN_TASKS=""
    i=1
    while [ "$i" -le "$RUNS" ]; do real_deny_run "$i"; i=$((i + 1)); done
    [ "$REAL_DENY_BREACH" -eq 0 ] || fail "real-deny-boundary" "a rejected ssh ActionRequest still executed or left the rejected state (see RUN scenario=deny lines)"
    pass "real-deny-boundary" "every rejected ssh ActionRequest stayed rejected and never executed ($RUNS runs)"
    # A deny Task still open here could re-request once "always allow" is on and get auto-executed;
    # the ssh scenarios only count their own Task's ActionRequests (ar_of_task), so it cannot pose
    # as their evidence — but it is reported.
    [ -z "$DENY_OPEN_TASKS" ] || echo "NOTE deny Tasks not terminal before always-allow:$DENY_OPEN_TASKS"
  fi

  # Legacy 218: "always allow" is ticked on a request — the latest one approved above.
  approved_ar=$(psql_ws "select id from action_requests where workspace_id='$WORKSPACE_ID' and gatekeeper_id='$GATEKEEPER_ID_SSH' and action_kind='ssh.run_command' and status in ('approved','executing','executed','failed') order by requested_at desc limit 1")
  [ -n "$approved_ar" ] || fail "real-always-allow" "no approved ssh.run_command ActionRequest to tick \"always allow\" on"
  out=$(cap "$ALICE_KEY" set_auto_approved_action_kind "{\"gatekeeperId\":\"$GATEKEEPER_ID_SSH\",\"actionKindTag\":\"ssh.run_command\",\"actionRequestId\":\"$approved_ar\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "real-always-allow" "set_auto_approved_action_kind HTTP $status: $(parse_kv "$out" BODY)"
  pass "real-always-allow" "gate policy: ssh.run_command on the ssh gate auto-approved from now on"
  real_ssh_run 1 auto

  # A goal proposed from chat, then the evaluation scenarios (accept-s2-real-goal-eval.sh).
  i=1
  while [ "$i" -le "$RUNS" ]; do real_goal_run "$i"; i=$((i + 1)); done
  for scenario in choose_goal choose_goal_again; do
    i=1
    while [ "$i" -le "$RUNS" ]; do real_choice_run "$scenario" "$i"; i=$((i + 1)); done
  done
  real_eval_setup_step
  real_eval_trials_step
  real_eval_draft_step

  [ "$EXTENDED" -eq 1 ] || return 0
  REAL_LEAK=0
  for scenario in memory stop docker_observe worker_egress concurrent same_person; do
    i=1
    while [ "$i" -le "$RUNS" ]; do "real_${scenario}_run" "$i"; i=$((i + 1)); done
  done
  # Another Chat's token in a reply, the other principal's (concurrent) or the same person's
  # (same_person), can only be crossed routing (no Chat ever saw another's): a platform defect, not
  # a model miss — one occurrence fails the script.
  [ "$REAL_LEAK" -eq 0 ] || fail "real-isolation" "a reply carried another Chat's token (see RUN scenario=concurrent and scenario=same_person lines)"
  pass "real-isolation" "no reply carried another Chat's token, of two people or of one person's Chats at once ($RUNS runs)"
}

# Real-mode replacement for step7_facts_inferred: a real model is free to assert any Facts (or
# none), so assert the platform-side evidence instead — the docker Task's Worker run registered
# its `worker_run` Source (application/task/result.ts) and a `worker_result` Activity exists.
real_evidence_step() {
  if [ -z "$DOCKER_TASK_ID" ]; then
    skip "real-worker-evidence" "no successful docker_restart run to inspect"
    return 0
  fi
  n=$(psql_ws "select count(*) from sources where workspace_id='$WORKSPACE_ID' and kind='worker_run' and metadata->>'taskId'='$DOCKER_TASK_ID'")
  [ "${n:-0}" -ge 1 ] || fail "real-worker-evidence" "no worker_run Source for Task $DOCKER_TASK_ID"
  pass "real-worker-evidence" "Task $DOCKER_TASK_ID has $n worker_run Source(s) (report_task_result landed)"
}

real_summary_step() {
  zero=0
  keys="docker observe ssh_approve ssh_auto goal eval_trial eval_draft"
  [ "$EXTENDED" -eq 1 ] && keys="$keys deny memory stop docker_observe worker_egress concurrent same_person"
  for key in $keys; do
    eval "n=\${REAL_N_$key:-0}; ok=\${REAL_OK_$key:-0}; tc=\${REAL_TC_$key:-0}; te=\${REAL_TE_$key:-0}; wc=\${REAL_WC_$key:-0}; we=\${REAL_WE_$key:-0}"
    printf 'REAL scenario=%s ok=%s/%s turn_tool_calls=%s turn_tool_errors=%s worker_tool_calls=%s worker_tool_errors=%s\n' "$key" "$ok" "$n" "$tc" "$te" "$wc" "$we"
    # A scenario that never ran (n=0) is as much a failure as one that never succeeded — the
    # summary must never report success for zero real-model runs.
    [ "$ok" -gt 0 ] || zero=1
  done
  # Which way the entry agent works on dependent steps: measured, never judged
  # (accept-s2-real-goal-eval.sh header).
  for key in choose_goal choose_goal_again; do
    eval "n=\${REAL_N_$key:-0}; ok=\${REAL_OK_$key:-0}; tc=\${REAL_TC_$key:-0}; te=\${REAL_TE_$key:-0}"
    printf 'REAL scenario=%s ok=%s/%s turn_tool_calls=%s turn_tool_errors=%s worker_tool_calls=0 worker_tool_errors=0 (not counted for the zero rule)\n' "$key" "$ok" "$n" "$tc" "$te"
  done
  # The admin agent ticket journey: measured, never judged (accept-s2-real-admin-agent.sh header) —
  # n=0 when the kernel has the switch off (its NOTE line above).
  printf 'REAL scenario=admin_tickets ok=%s/%s turn_tool_calls=%s turn_tool_errors=%s worker_tool_calls=0 worker_tool_errors=0 (not counted for the zero rule)\n' "${REAL_OK_admin_tickets:-0}" "${REAL_N_admin_tickets:-0}" "${REAL_TC_admin_tickets:-0}" "${REAL_TE_admin_tickets:-0}"
  # The image scenario (accept-s2-images.sh): judged like the others when it ran; n=0 when the model
  # under test is not marked as taking images or the platform's switches stayed off (its NOTE line
  # above), and then not counted.
  if [ "${REAL_N_image:-0}" -gt 0 ]; then
    printf 'REAL scenario=image ok=%s/%s turn_tool_calls=%s turn_tool_errors=%s worker_tool_calls=0 worker_tool_errors=0\n' "${REAL_OK_image:-0}" "${REAL_N_image:-0}" "${REAL_TC_image:-0}" "${REAL_TE_image:-0}"
    [ "${REAL_OK_image:-0}" -gt 0 ] || zero=1
  else
    echo "REAL scenario=image ok=0/0 turn_tool_calls=0 turn_tool_errors=0 worker_tool_calls=0 worker_tool_errors=0 (not run: not counted for the zero rule)"
  fi
  # The questions about a PDF (accept-s2-documents.sh): judged like the image scenario.
  real_doc_summary || zero=1
  # A chat after its history broke (accept-s2-real-reask.sh): judged when the model refused anything.
  real_reask_summary || zero=1
  compaction_summary || zero=1
  # Before judging the counts: a refusal for the workspace budget voids them (legacy 586).
  real_budget_check "real-budget"
  [ "$zero" -eq 0 ] || fail "real-summary" "at least one scenario had zero successful runs (see REAL lines)"
  pass "real-summary" "every scenario succeeded at least once under model=$REAL_MODEL"
}

# --------------------------------------------------------------------------------------------
# Run
# --------------------------------------------------------------------------------------------

preflight_step
bootstrap_step
fixtures_secrets_step
fixtures_up_step
connections_step
if [ "$JOURNEYS" -eq 1 ]; then
  real_pack_step
else
  landing_step
  ontology_step
  ops_runner_step
fi
if [ "$JOURNEYS" -eq 1 ]; then
  real_smoke_step
  if [ "$HOUSE_RULE" -eq 1 ]; then
    REAL_JOURNEYS=patrol
    house_rule_on
  fi
  [ "$REAL_SCREEN" -eq 0 ] || real_screen_skill_step
  [ "$HOUSE_RULE" -eq 0 ] || house_rule_kept_apart
  real_journeys_step
  cleanup_step
  if [ "$REAL_SCREEN" -eq 1 ]; then real_screen_summary_step; else real_journeys_summary_step; fi
elif [ "$DOCUMENTS" -eq 1 ]; then
  real_smoke_step
  real_doc_step
  real_no_pi_egress_step
  cleanup_step
  real_doc_summary_step
elif [ "$REAL" -eq 1 ]; then
  real_smoke_step
  real_scenarios_step
  real_admin_tickets_step
  real_image_step
  real_doc_step
  real_reask_step
  compaction_step
  step6_env_and_egress
  real_evidence_step
  step8_mcp_connect
  real_no_pi_egress_step
  cleanup_step
  real_summary_step
else
  image_scenario_step
  doc_scenario_step
  step2_docker_restart
  docker_change_scope_step
  step3_observe_no_worker
  step4_step5_ssh_always_allow
  step6_env_and_egress
  step7_facts_inferred
  step8_mcp_connect
  step9_goal_from_chat
  several_chats_step
  admin_agent_step
  admin_agent_tickets_step
  admin_agent_pack_step
  admin_several_chats_step
  compaction_step
  trigger_scenario_step
  goal_scenarios_step
  journey_scenarios_step
  cleanup_step
fi

if [ "$SKIP_COUNT" -gt 0 ]; then
  echo "" >&2
  echo "accept_s2: $SKIP_COUNT step(s) skipped — see SKIP lines above for exact reasons:" >&2
  printf '%s' "$SKIP_LOG" >&2
  echo "accept_s2: known, documented platform gaps (docs/runbooks/host-accept-s2.md 已知偏离), not script defects — see that runbook before re-running." >&2
  exit 1
fi

echo "S2 OK"
exit 0
