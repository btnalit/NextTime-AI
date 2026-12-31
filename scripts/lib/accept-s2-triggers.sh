# scripts/lib/accept-s2-triggers.sh — S11 C-006 TR3 (docs/console-backend-followup-design-2026-12-03.md
# §5.14 last row, §7.2): a scheduled task (Trigger) whose time comes while the stack runs. Run by
# scripts/accept_s2.sh in its fake-provider path (`trigger_scenario_step`, before the goal
# scenarios) and cleaned up by its cleanup_step (`trigger_cleanup`). Sourced by accept_s2.sh after
# accept-s2-admin-agent.sh, whose administrator it may share; POSIX sh, same conventions
# (pass/fail, cap, parse_kv, run_driver, no temp file, no jq).
#
# What it proves on the stack as deployed — what the kernel's integration tests
# (application/trigger/*.integration.test.ts, on a real database) cannot: the composition root
# really starts the timer, and a run it starts goes through the goal advancer, a Worker Task and
# the platform's acceptance check to its end with nobody calling anything in between.
#   - alice (owner) proposes and publishes a Procedure — one ops-runner step that asks for a public
#     page, reads the stock API through its gate and reports both answers (fake-llm's
#     scheduled_look), and a verify step whose check the platform makes on the http gate
#     (stock.get shows NXT). The accept stack has no Procedure of its own;
#   - she makes a read-only Trigger from it, its schedule `once`, 45 s ahead on the database's
#     clock (the one the timer compares with): active at once, revision 1, that time next;
#   - the timer takes it up on its own: one run, cause `schedule` (not a catch-up), at most 60 s
#     after its time (a 15 s tick), started, naming the GoalRun it made; the Trigger then reads
#     `ended`;
#   - that goal names this Trigger and run (fromTrigger), is alice's, and completes achieved,
#     verified by its check, one Task for its one step; its milestones land in the Trigger's own
#     conversation;
#   - the rows written for the run are the Trigger's: acting_through `trigger`, alice the actor,
#     the run named in the payload (I-T9);
#   - beside it, at the same time, a read-only Trigger of a sentence (TR3b, `action.kind = prompt`):
#     the workspace's read-only Worker pinned when it is made (alice publishes `trigger-reader`
#     for it first: ops-runner here declares `request_action`, so it does not qualify), its goal one
#     step that reports and no check, so it ends `reported` (goal 0023) — and the rehearsal's
#     rollback stage then runs the previous release on a database holding such a goal (#1721
#     host-ci seat). `trigger-reader` is deprecated again once that goal has ended, so the goal
#     scenarios after this one find the Workers they look for, as before.
#   - neither run reached a public address (legacy 1050): the Procedure's Worker asked for a public
#     page and the egress proxy refused it, and every request either run's container made through the
#     proxy (each asks for one as it starts, the entrypoint's own probe) reads refused,
#     source-deny-all, on its WorkerRun's Activity. Refused so, the same Worker read the stock API
#     through its gate, and its every turn was a model call through llm-proxy.
# What a run does when it cannot start, is skipped or fails, and the platform's pause, are the
# integration tests' (fire.integration.test.ts, trigger-service.integration.test.ts).
#
# The switch: scheduled tasks are off for the whole platform until an administrator turns them on
# (platform settings, triggersEnabled). On, the scenario runs and leaves it on. Off, it runs only
# with ACCEPT_TRIGGERS=1 (scripts/staging-rehearsal.sh sets it): the run's platform administrator
# (the admin agent scenarios', or one made here the same way, platform_admin_login) turns them on,
# and turns them off again as soon as the run has started its goal (trigger_switch_off, part of
# trigger-fired): nothing after that reads the switch — only the timer taking up a due Trigger
# does (application/trigger/timer.ts, fire.ts), never a goal's advance or a run's settling. They
# are on for about a minute, then: 45 s to its time plus at most one 15 s tick. trigger_cleanup
# turns them off when the scenario stops before that. Otherwise nothing here creates anything and
# one `NOTE triggers …` line says so (a NOTE, not a SKIP: the run still ends in "S2 OK"). On the
# production host ACCEPT_TRIGGERS stays unset unless the maintainer agrees on the spot
# (docs/runbooks/host-accept-s2.md): in that minute, every active Trigger on the host whose time
# comes fires too.
#
# Cleanup (trigger_cleanup, logged, never failed; with --keep too — the switch is the platform's,
# not a fixture): a Trigger still active (its time never came) deleted, `trigger-reader` deprecated
# while it is still published, then the switch turned off
# when this run turned it on and it is still on (the scenario stopped before its run started, or
# turning it off there failed); when that fails too, one line points to the way by hand
# (docs/runbooks/host-accept-s2.md §6). Its goal is in GOALS_STARTED, ended by cleanup_step like
# the goal scenarios' if it is still live. The Procedure stays published in the run's workspace,
# as every other row there does.

TRIGGER_ID=""
TRIGGER_PROMPT_ID=""
TRIGGER_READER_ID=""
TRIGGER_READER_VERSION=""
TRIGGER_SWITCHED_ON=0
TRIGGER_SWITCH_NOTE=""

# 1 lets the scenario turn scheduled tasks on when they are off (header); otherwise a NOTE line.
ACCEPT_TRIGGERS="${ACCEPT_TRIGGERS:-0}"

# The platform's switch as stored: `t` when on; `f`, or nothing while the settings were never
# written, when off.
trigger_switch() {
  psql_ws "select coalesce((settings->>'triggersEnabled')::boolean, false) from platform_settings where singleton"
}

# trigger_get <expr> [triggerId]: get_trigger as alice (of TRIGGER_ID unless named), <expr>
# evaluated against the parsed body (`d`).
trigger_get() {
  parse_kv "$(cap "$ALICE_KEY" get_trigger "{\"triggerId\":\"${2:-$TRIGGER_ID}\"}" "$1")" EXTRACTED
}

# trigger_runs <expr> [triggerId]: list_trigger_runs as alice (of TRIGGER_ID unless named), <expr>
# evaluated against the parsed body (`d`).
trigger_runs() {
  parse_kv "$(cap "$ALICE_KEY" list_trigger_runs "{\"triggerId\":\"${2:-$TRIGGER_ID}\"}" "$1")" EXTRACTED
}

# What a failed check prints about the Trigger: its state and every run.
TRIGGER_EVIDENCE_EXPR="JSON.stringify({status: d.result.status, pauseReason: d.result.pauseReason, nextRunAt: d.result.nextRunAt, consecutiveFailures: d.result.consecutiveFailures, lastRun: d.result.lastRun})"
TRIGGER_RUNS_EXPR="JSON.stringify(d.result.items.map((r) => [r.cause, r.outcome, r.skipReason, r.failure, r.scheduledFor, r.firedAt, r.goalRunId, r.goalStatus]))"

trigger_fail() {
  fail "$1" "$2 — trigger: $(trigger_get "$TRIGGER_EVIDENCE_EXPR") runs: $(trigger_runs "$TRIGGER_RUNS_EXPR")"
}

# Returns 1, after its NOTE line, when the scenario does not run (header).
trigger_switch_on() {
  if [ "$(trigger_switch)" = "t" ]; then
    pass "trigger-switch" "the platform has scheduled tasks on already; the scenario leaves that as it is"
    return 0
  fi
  if [ "$ACCEPT_TRIGGERS" != "1" ]; then
    echo "NOTE triggers the scheduled task scenario not run: the platform has scheduled tasks off and ACCEPT_TRIGGERS is not 1 — it turns them on, for about a minute, only when asked (docs/runbooks/host-accept-s2.md)"
    return 1
  fi
  platform_admin_login trigger-switch
  # Before the call: a call that went through but whose answer was lost is turned off again too.
  TRIGGER_SWITCHED_ON=1
  out=$(cap "$(admin_cred)" update_platform_settings '{"triggersEnabled":true}' 'String(d.result.triggersEnabled)')
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "trigger-switch" "update_platform_settings(triggersEnabled true) HTTP $status: $(parse_kv "$out" BODY)"
  [ "$(parse_kv "$out" EXTRACTED)" = "true" ] || fail "trigger-switch" "update_platform_settings answered triggersEnabled '$(parse_kv "$out" EXTRACTED)', expected true"
  [ "$(trigger_switch)" = "t" ] || fail "trigger-switch" "the stored settings read triggersEnabled '$(trigger_switch)' after the call, expected t"
  pass "trigger-switch" "administrator $ADMIN_USER_ID turned scheduled tasks on for this run (ACCEPT_TRIGGERS=1); off again once its run has started"
}

# Turns the switch off again once the run has started its goal (header), when this run turned it
# on. A failure FAILs trigger-switch; trigger_cleanup then tries again.
trigger_switch_off() {
  [ "$TRIGGER_SWITCHED_ON" = "1" ] || return 0
  out=$(cap "$(admin_cred)" update_platform_settings '{"triggersEnabled":false}' 'String(d.result.triggersEnabled)')
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "trigger-switch" "turning scheduled tasks off again once the run started: update_platform_settings(triggersEnabled false) HTTP $status: $(parse_kv "$out" BODY)"
  [ "$(trigger_switch)" = "f" ] || fail "trigger-switch" "the stored settings read triggersEnabled '$(trigger_switch)' after turning scheduled tasks off again, expected f"
  TRIGGER_SWITCHED_ON=0
  TRIGGER_SWITCH_NOTE="; scheduled tasks turned off again (this run turned them on)"
}

# trigger_procedure <nonce>: alice proposes and publishes the Procedure the Trigger starts. Sets
# TRIGGER_PROCEDURE_ID.
trigger_procedure() {
  # The run is read-only, so its plan cannot act and a check that holds already is enough (RS2).
  check=$(goal_stock_check_json)
  procedure="{\"name\":\"accept-s2-trigger-$1\",\"description\":\"accept_s2 scheduled task $1: one ops-runner step looks and reports; the platform reads the test stock API.\",\"steps\":[{\"kind\":\"worker\",\"definitionId\":\"$OPS_RUNNER_ID\",\"version\":$OPS_RUNNER_VERSION,\"key\":\"report\",\"input\":\"ACCEPT_S2_SCENARIO=scheduled_look GOAL_NONCE=trigger-$1 STEP=report\"},{\"kind\":\"verify\",\"description\":\"the test stock API shows NXT\",\"check\":$check}]}"
  out=$(cap "$ALICE_KEY" propose_procedure "{\"procedure\":$procedure}" "[d.result.id, d.result.version, d.result.status, d.result.draftDigest].join(',')")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "trigger-procedure" "propose_procedure HTTP $status: $(parse_kv "$out" BODY)"
  proposed=$(parse_kv "$out" EXTRACTED)
  TRIGGER_PROCEDURE_ID=$(printf '%s' "$proposed" | cut -d, -f1)
  digest=$(printf '%s' "$proposed" | cut -d, -f4)
  [ "$(printf '%s' "$proposed" | cut -d, -f2,3)" = "1,draft" ] && [ -n "$digest" ] \
    || fail "trigger-procedure" "propose_procedure answered '$proposed', expected a new draft, version 1, with its digest"
  out=$(cap "$ALICE_KEY" publish_procedure "{\"procedureId\":\"$TRIGGER_PROCEDURE_ID\",\"version\":1,\"draftDigest\":\"$digest\"}" "[d.result.status, d.result.version].join(',')")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "trigger-procedure" "publish_procedure HTTP $status: $(parse_kv "$out" BODY)"
  [ "$(parse_kv "$out" EXTRACTED)" = "published,1" ] || fail "trigger-procedure" "publish_procedure answered '$(parse_kv "$out" EXTRACTED)', expected published,1"
  pass "trigger-procedure" "alice proposed and published Procedure $TRIGGER_PROCEDURE_ID (accept-s2-trigger-$1, version 1): one ops-runner step looking and reporting, its check on stock.get"
}

# trigger_reader: alice proposes and publishes `trigger-reader` — no gate and no `capabilities`
# (the Worker ceiling without any execute-class capability: a read-only Worker, design 5.15), the
# run's fake model, as report-runner (accept-s2-goals.sh). Sets TRIGGER_READER_ID and _VERSION.
trigger_reader() {
  def="{\"name\":\"trigger-reader\",\"description\":\"Read-only Worker for accept_s2's scheduled sentence: reports what its Task's input asks; no gate, acts on no system.\",\"skills\":[],\"egressDeny\":[],\"model\":\"${ACCEPT_S2_MODEL:-fake/fake-echo}\",\"systemPrompt\":\"You are a read-only Worker. Read your Task's input and report what it asks for with report_result. You have no gate and cannot act on any system.\"}"
  out=$(cap "$ALICE_KEY" propose_worker_definition "{\"kind\":\"worker\",\"definition\":$def}" "[d.result.id, d.result.version].join(',')")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "trigger-reader" "propose_worker_definition HTTP $status: $(parse_kv "$out" BODY)"
  pair=$(parse_kv "$out" EXTRACTED)
  TRIGGER_READER_ID=${pair%%,*}
  TRIGGER_READER_VERSION=${pair#*,}
  out=$(cap "$ALICE_KEY" publish_worker_definition "{\"definitionId\":\"$TRIGGER_READER_ID\",\"version\":$TRIGGER_READER_VERSION}" "d.result.status")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "trigger-reader" "publish_worker_definition HTTP $status: $(parse_kv "$out" BODY)"
  pass "trigger-reader" "trigger-reader@$TRIGGER_READER_VERSION published ($TRIGGER_READER_ID): no gate, nothing it can execute"
}

# trigger_reader_deprecate: deprecates `trigger-reader` again (header). FAILs trigger-reader.
trigger_reader_deprecate() {
  [ -n "$TRIGGER_READER_ID" ] || return 0
  out=$(cap "$ALICE_KEY" deprecate_worker_definition "{\"definitionId\":\"$TRIGGER_READER_ID\",\"version\":$TRIGGER_READER_VERSION}" "d.result.status")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] && [ "$(parse_kv "$out" EXTRACTED)" = "deprecated" ] \
    || fail "trigger-reader" "deprecate_worker_definition HTTP $status, '$(parse_kv "$out" EXTRACTED)': $(parse_kv "$out" BODY)"
  TRIGGER_READER_ID=""
}

# trigger_egress <goalRunId>: what <goalRunId>'s Workers asked the egress proxy for, as its reports
# left it on their WorkerRuns' Activities — `<requests>,<refused source-deny-all>`. The proxy reports
# in batches, so it is polled until there is one, 60 s at most.
trigger_egress() {
  attempt=0
  while :; do
    asked=$(psql_ws "select count(*) || ',' || count(*) filter (where e->>'allowed' = 'false' and e->>'reason' = 'source-deny-all') from tasks t join worker_runs w on w.workspace_id = t.workspace_id and w.task_id = t.id join activities a on a.workspace_id = w.workspace_id and a.id = w.activity_id, jsonb_array_elements(coalesce(a.metadata->'egress', '[]'::jsonb)) e where t.workspace_id='$WORKSPACE_ID' and t.goal_run_id='$1'")
    [ "${asked%%,*}" = "0" ] && [ "$attempt" -lt 60 ] || break
    attempt=$((attempt + 1))
    sleep 1
  done
  printf '%s' "$asked"
}

trigger_scenario_step() {
  trigger_switch_on || return 0
  n=$(real_token)
  trigger_procedure "$n"
  trigger_reader

  # The time, on the database's clock: the timer's claim compares next_run_at with its now().
  at=$(psql_ws "select to_char(date_trunc('second', now() + interval '45 seconds') at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')")
  [ -n "$at" ] || fail "trigger-created" "could not read the database's clock"
  out=$(cap "$ALICE_KEY" create_trigger "{\"name\":\"accept-s2 scheduled task $n\",\"schedule\":{\"kind\":\"once\",\"at\":\"$at\",\"timezone\":\"UTC\"},\"action\":{\"kind\":\"procedure\",\"procedureId\":\"$TRIGGER_PROCEDURE_ID\"},\"readOnly\":true,\"budget\":$GOAL_BUDGET}" "[d.result.id, d.result.status, d.result.revision, Date.parse(d.result.nextRunAt) === Date.parse('$at'), d.result.readOnly, d.result.action.version, d.result.chatId || ''].join(',')")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "trigger-created" "create_trigger HTTP $status: $(parse_kv "$out" BODY)"
  made=$(parse_kv "$out" EXTRACTED)
  TRIGGER_ID=${made%%,*}
  trigger_chat=${made##*,}
  [ "$(printf '%s' "$made" | cut -d, -f2-6)" = "active,1,true,true,1" ] && [ -n "$trigger_chat" ] \
    || trigger_fail "trigger-created" "create_trigger answered '$made', expected active, revision 1, next at $at, read-only, the Procedure's version 1 pinned, and its own conversation"
  pass "trigger-created" "alice made Trigger $TRIGGER_ID from it, read-only, once at $at (UTC): active, revision 1, version 1 pinned, its own conversation $trigger_chat"

  # A sentence for the read-only Worker, at the same time: no budget (the platform's), no check.
  # fake-llm's goal_step answers its one step as it answers the Procedure's.
  out=$(cap "$ALICE_KEY" create_trigger "{\"name\":\"accept-s2 scheduled sentence $n\",\"schedule\":{\"kind\":\"once\",\"at\":\"$at\",\"timezone\":\"UTC\"},\"action\":{\"kind\":\"prompt\",\"text\":\"ACCEPT_S2_SCENARIO=goal_step GOAL_NONCE=trigger-prompt-$n STEP=report\"},\"readOnly\":true}" "[d.result.id, d.result.status, d.result.revision, Date.parse(d.result.nextRunAt) === Date.parse('$at'), d.result.readOnly, d.result.action.kind, d.result.action.workerDefinitionId || '', d.result.chatId || ''].join(',')")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "trigger-prompt-created" "create_trigger (prompt) HTTP $status: $(parse_kv "$out" BODY)"
  made=$(parse_kv "$out" EXTRACTED)
  TRIGGER_PROMPT_ID=${made%%,*}
  prompt_chat=${made##*,}
  prompt_worker=$(printf '%s' "$made" | cut -d, -f7)
  [ "$(printf '%s' "$made" | cut -d, -f2-6)" = "active,1,true,true,prompt" ] && [ -n "$prompt_worker" ] && [ -n "$prompt_chat" ] \
    || fail "trigger-prompt-created" "create_trigger (prompt) answered '$made', expected active, revision 1, next at $at, read-only, a sentence with the read-only Worker pinned, and its own conversation"
  pass "trigger-prompt-created" "alice made Trigger $TRIGGER_PROMPT_ID of a sentence, read-only, once at $at (UTC): active, read-only Worker $prompt_worker pinned, its own conversation $prompt_chat"

  # Nobody calls anything from here on: the timer takes it up (a 15 s tick), the advancer runs it.
  # 45 s to its time, 60 s for the timer to be late, a margin.
  runs_expr="d.result.items.map((r) => [r.cause, r.outcome, r.revision, Date.parse(r.scheduledFor) === Date.parse('$at'), Date.parse(r.firedAt) - Date.parse(r.scheduledFor), r.goalRunId || ''].join(':')).join(',')"
  deadline=$(($(date +%s) + 150))
  while :; do
    runs=$(trigger_runs "$runs_expr")
    [ -z "$runs" ] || break
    [ "$(date +%s)" -lt "$deadline" ] || trigger_fail "trigger-fired" "no run of Trigger $TRIGGER_ID within 150 s of making it (its time $at)"
    sleep 3
  done
  case "$runs" in
    schedule:started:1:true:*:*) : ;;
    *) trigger_fail "trigger-fired" "Trigger $TRIGGER_ID's runs read '$runs', expected one, cause schedule, started under revision 1 at $at" ;;
  esac
  late=$(printf '%s' "$runs" | cut -d: -f5)
  TRIGGER_GOAL_ID=$(printf '%s' "$runs" | cut -d: -f6)
  [ "$late" -ge 0 ] 2>/dev/null && [ "$late" -le 60000 ] || trigger_fail "trigger-fired" "the run was taken up ${late} ms after its time, expected within 60 s (a 15 s tick)"
  [ -n "$TRIGGER_GOAL_ID" ] || trigger_fail "trigger-fired" "the run started no GoalRun it names"
  GOALS_STARTED="$GOALS_STARTED $TRIGGER_GOAL_ID"
  # The same time: the same tick takes both up. Polled a little, then the switch goes off.
  prompt_runs_expr="d.result.items.map((r) => [r.cause, r.outcome, r.revision, Date.parse(r.scheduledFor) === Date.parse('$at'), r.goalRunId || ''].join(':')).join(',')"
  deadline=$(($(date +%s) + 30))
  while :; do
    prompt_runs=$(trigger_runs "$prompt_runs_expr" "$TRIGGER_PROMPT_ID")
    [ -z "$prompt_runs" ] || break
    [ "$(date +%s)" -lt "$deadline" ] || fail "trigger-prompt-fired" "no run of Trigger $TRIGGER_PROMPT_ID within 30 s of the other one's (their time $at)"
    sleep 3
  done
  case "$prompt_runs" in
    schedule:started:1:true:*) : ;;
    *) fail "trigger-prompt-fired" "Trigger $TRIGGER_PROMPT_ID's runs read '$prompt_runs', expected one, cause schedule, started under revision 1 at $at" ;;
  esac
  TRIGGER_PROMPT_GOAL_ID=${prompt_runs##*:}
  [ -n "$TRIGGER_PROMPT_GOAL_ID" ] || fail "trigger-prompt-fired" "the sentence's run started no GoalRun it names"
  GOALS_STARTED="$GOALS_STARTED $TRIGGER_PROMPT_GOAL_ID"
  trigger_switch_off
  ended=$(trigger_get "[d.result.status, d.result.nextRunAt, d.result.consecutiveFailures, d.result.lastRun ? d.result.lastRun.goalRunId : ''].join(',')")
  [ "$ended" = "ended,,0,$TRIGGER_GOAL_ID" ] || trigger_fail "trigger-fired" "after its one time Trigger $TRIGGER_ID reads '$ended', expected ended, no next time, no failures, its last run naming goal $TRIGGER_GOAL_ID"
  pass "trigger-fired" "the timer took Trigger $TRIGGER_ID up ${late} ms after its time on its own: one run, cause schedule, started goal $TRIGGER_GOAL_ID; the Trigger then ended$TRIGGER_SWITCH_NOTE"

  from=$(goal_get "$TRIGGER_GOAL_ID" "[d.result.fromTrigger ? d.result.fromTrigger.triggerId : 'none', d.result.onBehalfOf, d.result.turnId || '', d.result.currentRevision].join(',')")
  [ "$from" = "$TRIGGER_ID,$ALICE_PRINCIPAL_ID,,1" ] || goal_fail "trigger-goal" "$TRIGGER_GOAL_ID" "goal $TRIGGER_GOAL_ID reads '$from', expected fromTrigger $TRIGGER_ID, on alice's behalf ($ALICE_PRINCIPAL_ID), no Turn, revision 1 confirmed"
  goal_wait "$TRIGGER_GOAL_ID" 360 "$GOAL_END_EXPR" 'completed,*' 'paused,*' 'cancelled,*' 'failed,*' \
    || goal_fail "trigger-goal" "$TRIGGER_GOAL_ID" "goal $TRIGGER_GOAL_ID did not settle within 360s (last '$GOAL_WAIT_VALUE')"
  [ "$GOAL_WAIT_VALUE" = "completed,achieved,verified_by_check," ] || goal_fail "trigger-goal" "$TRIGGER_GOAL_ID" "goal $TRIGGER_GOAL_ID ended '$GOAL_WAIT_VALUE', expected completed,achieved,verified_by_check"
  steps=$(goal_get "$TRIGGER_GOAL_ID" "d.result.steps.map((s) => s.stepKey + ':' + s.status + ':' + s.attempts.length).join(',')")
  tasks=$(goal_tasks "$TRIGGER_GOAL_ID")
  [ "$steps|$tasks" = "report:succeeded:1|1" ] || goal_fail "trigger-goal" "$TRIGGER_GOAL_ID" "the steps read '$steps' with $tasks Task row(s), expected report succeeded on its first attempt, one Task"
  pass "trigger-goal" "goal $TRIGGER_GOAL_ID, started by Trigger $TRIGGER_ID for alice, completed(achieved, verified_by_check) on its own: one step, one Task"

  # Its milestones in the Trigger's own conversation (§5.8 结果去向): through the outbox, in no
  # promised order (as S1's), polled until all four are there or 60 s are up.
  lines=""
  attempt=0
  while [ "$attempt" -lt 60 ]; do
    lines=$(psql_ws "select coalesce(string_agg(content->>'change', ',' order by content->>'change'), '') from chat_messages where workspace_id='$WORKSPACE_ID' and chat_id='$trigger_chat' and role='system' and content->>'kind'='system.goal_update' and content->>'goalRunId'='$TRIGGER_GOAL_ID'")
    [ "$lines" = "complete,confirm,propose,verify" ] && break
    attempt=$((attempt + 1))
    sleep 1
  done
  [ "$lines" = "complete,confirm,propose,verify" ] || goal_fail "trigger-conversation" "$TRIGGER_GOAL_ID" "the Trigger's conversation $trigger_chat holds goal $TRIGGER_GOAL_ID's milestones '$lines' (sorted) after 60s, expected complete,confirm,propose,verify, each once"
  run_settled=$(trigger_runs "d.result.items.map((r) => r.goalStatus).join(',')")
  [ "$run_settled" = "completed" ] || trigger_fail "trigger-conversation" "the run reads its goal '$run_settled', expected completed"
  pass "trigger-conversation" "the Trigger's conversation $trigger_chat shows the goal's milestones (proposed, confirmed, checking, completed); its run reads the goal completed"

  # I-T9: what was written for the run is the Trigger's — alice the actor, through the Trigger,
  # the run in the payload — never a session's.
  run_id=$(trigger_runs "d.result.items[0].id")
  rows=$(psql_ws "select coalesce(string_agg(distinct action, ',' order by action), '') from audit_records where workspace_id='$WORKSPACE_ID' and acting_through='trigger' and payload->'fromTrigger'->>'triggerRunId'='$run_id'")
  strays=$(psql_ws "select count(*) from audit_records where workspace_id='$WORKSPACE_ID' and acting_through='trigger' and payload->'fromTrigger'->>'triggerRunId'='$run_id' and (actor_principal_id is distinct from '$ALICE_PRINCIPAL_ID' or acting_session_id is not null)")
  case ",$rows," in
    *,plan_revision.accept,*) : ;;
    *) trigger_fail "trigger-audit" "the audit rows written through Trigger $TRIGGER_ID for run $run_id read '$rows', expected the goal's confirmation (plan_revision.accept) among them" ;;
  esac
  [ "$strays" = "0" ] || trigger_fail "trigger-audit" "$strays audit row(s) written through Trigger $TRIGGER_ID for run $run_id name another actor than alice or a session"
  pass "trigger-audit" "the rows written for run $run_id ($rows) are the Trigger's: acting_through trigger, alice the actor, no session"

  # The sentence's goal: one step on the pinned Worker, read-only, no check — it ends reported
  # (completed, no outcome on the row; `reported` on the wire), its report in its own conversation.
  from=$(goal_get "$TRIGGER_PROMPT_GOAL_ID" "[d.result.fromTrigger ? d.result.fromTrigger.triggerId : 'none', d.result.onBehalfOf, d.result.currentRevision].join(',')"),$(psql_ws "select read_only from goal_runs where workspace_id='$WORKSPACE_ID' and id='$TRIGGER_PROMPT_GOAL_ID'")
  [ "$from" = "$TRIGGER_PROMPT_ID,$ALICE_PRINCIPAL_ID,1,t" ] || goal_fail "trigger-prompt-goal" "$TRIGGER_PROMPT_GOAL_ID" "goal $TRIGGER_PROMPT_GOAL_ID reads '$from', expected fromTrigger $TRIGGER_PROMPT_ID, on alice's behalf ($ALICE_PRINCIPAL_ID), read-only, revision 1 confirmed"
  goal_wait "$TRIGGER_PROMPT_GOAL_ID" 360 "$GOAL_END_EXPR" 'completed,*' 'paused,*' 'cancelled,*' 'failed,*' \
    || goal_fail "trigger-prompt-goal" "$TRIGGER_PROMPT_GOAL_ID" "goal $TRIGGER_PROMPT_GOAL_ID did not settle within 360s (last '$GOAL_WAIT_VALUE')"
  [ "$GOAL_WAIT_VALUE" = "completed,reported,," ] || goal_fail "trigger-prompt-goal" "$TRIGGER_PROMPT_GOAL_ID" "goal $TRIGGER_PROMPT_GOAL_ID ended '$GOAL_WAIT_VALUE', expected completed,reported (no outcome basis)"
  stored=$(psql_ws "select coalesce(outcome, 'null') || ',' || coalesce(outcome_basis, 'null') from goal_runs where workspace_id='$WORKSPACE_ID' and id='$TRIGGER_PROMPT_GOAL_ID'")
  steps=$(goal_get "$TRIGGER_PROMPT_GOAL_ID" "d.result.steps.map((s) => s.stepKey + ':' + s.status + ':' + s.attempts.length).join(',')")
  tasks=$(psql_ws "select coalesce(string_agg(worker_definition_id::text, ','), '') from tasks where workspace_id='$WORKSPACE_ID' and goal_run_id='$TRIGGER_PROMPT_GOAL_ID'")
  [ "$stored|$steps|$tasks" = "null,null|report:succeeded:1|$prompt_worker" ] || goal_fail "trigger-prompt-goal" "$TRIGGER_PROMPT_GOAL_ID" "the row's outcome reads '$stored', the steps '$steps', its Tasks' Workers '$tasks'; expected no outcome stored, report succeeded on its first attempt, one Task on the pinned Worker $prompt_worker"
  lines=""
  attempt=0
  while [ "$attempt" -lt 60 ]; do
    lines=$(psql_ws "select coalesce(string_agg(content->>'change', ',' order by content->>'change'), '') from chat_messages where workspace_id='$WORKSPACE_ID' and chat_id='$prompt_chat' and role='system' and content->>'kind'='system.goal_update' and content->>'goalRunId'='$TRIGGER_PROMPT_GOAL_ID'")
    [ "$lines" = "confirm,propose,report" ] && break
    attempt=$((attempt + 1))
    sleep 1
  done
  [ "$lines" = "confirm,propose,report" ] || goal_fail "trigger-prompt-goal" "$TRIGGER_PROMPT_GOAL_ID" "the sentence's conversation $prompt_chat holds goal $TRIGGER_PROMPT_GOAL_ID's milestones '$lines' (sorted) after 60s, expected confirm,propose,report, each once"
  ended=$(trigger_get "[d.result.status, d.result.consecutiveFailures].join(',')" "$TRIGGER_PROMPT_ID")
  [ "$ended" = "ended,0" ] || fail "trigger-prompt-goal" "after its one time Trigger $TRIGGER_PROMPT_ID reads '$ended', expected ended, no failures"
  trigger_reader_deprecate
  pass "trigger-prompt-goal" "goal $TRIGGER_PROMPT_GOAL_ID, started by the sentence's Trigger $TRIGGER_PROMPT_ID for alice, ended reported on its own: no outcome stored, one step on the pinned Worker, one Task, its milestones (proposed, confirmed, reported) in its own conversation; trigger-reader deprecated again"

  # Legacy 1050 (header). The report is the Worker's own words, so the proxy's record is read too.
  report=$(psql_ws "select string_agg(f, ' | ') from tasks t, jsonb_array_elements_text(t.result->'findings') f where t.workspace_id='$WORKSPACE_ID' and t.goal_run_id='$TRIGGER_GOAL_ID'")
  case "$report" in
    *"PUBLIC_CONNECT=403 PUBLIC_EXIT="*"stock API: "*NXT*) : ;;
    *) fail "trigger-egress" "the Worker of goal $TRIGGER_GOAL_ID reported '$report', expected its public page refused by the egress proxy (PUBLIC_CONNECT=403) and the stock API's NXT read through its gate" ;;
  esac
  asked=$(trigger_egress "$TRIGGER_GOAL_ID")
  prompt_asked=$(trigger_egress "$TRIGGER_PROMPT_GOAL_ID")
  for counts in "$asked" "$prompt_asked"; do
    [ "${counts%%,*}" -ge 1 ] 2>/dev/null && [ "${counts%%,*}" = "${counts##*,}" ] \
      || fail "trigger-egress" "the requests the two runs' containers made through the egress proxy read '$asked' and '$prompt_asked' (made,refused source-deny-all), expected at least one each and every one refused"
  done
  pass "trigger-egress" "neither run reached a public address: the egress proxy refused every request of their containers (${asked%%,*} and ${prompt_asked%%,*}, source-deny-all); refused so, the Procedure's Worker still read the stock API through its gate and reported"
}

# Logged, never failed (header). Before admin_agent_cleanup: turning the switch off is the
# administrator's call, and that cleanup demotes it.
trigger_cleanup() {
  for made in $TRIGGER_ID $TRIGGER_PROMPT_ID; do
    state=$(trigger_get "d.result.status" "$made")
    if [ "$state" = "active" ] || [ "$state" = "paused" ]; then
      out=$(cap "$ALICE_KEY" delete_trigger "{\"triggerId\":\"$made\"}" "d.result.status")
      echo "cleanup: Trigger $made was $state — delete_trigger HTTP $(parse_kv "$out" HTTP_STATUS), now '$(parse_kv "$out" EXTRACTED)'"
    fi
  done
  if [ -n "$TRIGGER_READER_ID" ]; then
    out=$(cap "$ALICE_KEY" deprecate_worker_definition "{\"definitionId\":\"$TRIGGER_READER_ID\",\"version\":$TRIGGER_READER_VERSION}" "d.result.status")
    echo "cleanup: trigger-reader $TRIGGER_READER_ID — deprecate_worker_definition HTTP $(parse_kv "$out" HTTP_STATUS), now '$(parse_kv "$out" EXTRACTED)'"
  fi
  [ "$TRIGGER_SWITCHED_ON" = "1" ] || return 0
  if [ -n "$ADMIN_SESSION" ]; then
    out=$(cap "$(admin_cred)" update_platform_settings '{"triggersEnabled":false}' 'String(d.result.triggersEnabled)')
    status=$(parse_kv "$out" HTTP_STATUS)
    echo "cleanup: update_platform_settings(triggersEnabled false) HTTP $status, now '$(parse_kv "$out" EXTRACTED)'"
    if [ "$status" = "200" ]; then
      TRIGGER_SWITCHED_ON=0
      return 0
    fi
  fi
  echo "cleanup: scheduled tasks are still on — this run turned them on and could not turn them off (no administrator session left, or the call failed); a platform administrator turns them off by hand: docs/runbooks/host-accept-s2.md §6"
}
