# scripts/lib/accept-s2-real-goal-eval.sh — real-model scenarios for proposing a goal from chat
# (S11, zod 4 tool schemas and error text: #829), one evaluation trial of one case (S10 E3-2a,
# #822) and one draft evaluation through the funnel (S10 E3-2b, #833). Run by scripts/accept_s2.sh
# --real from real_scenarios_step, after the ssh scenarios; sourced right after
# accept-s2-goals.sh. POSIX sh, same conventions (pass/fail, cap, parse_kv, psql_ws, no temp file,
# no jq). docs/runbooks/host-accept-real-model.md §4 lists what each one judges.
#
# As every real scenario, each is judged on its outcome only — a real model decides for itself —
# and one RUN line per try carries bounded markers, never reply or report text (the repository
# and run artifacts are public).
#
#   goal        — alice asks her entry agent, in a new chat, to propose (not confirm) a goal whose
#                 step the ops-runner Worker runs and whose acceptance the platform checks on the
#                 test stock API. ok: the Turn completed, at least one GoalRun originated in it
#                 is `proposed`, none of them has a checkpoint: nobody asked to look first
#                 (`checkpoints=`, GO19a), and none expects a reading of that API to change
#                 (`expects=`, RS2): its symbol is the same before any work, so such a goal would
#                 stop before its first step. The RUN line counts those GoalRuns (`goals=`), the Turn's
#                 propose_goal calls and those that failed (the kernel's zod 4 error text went back
#                 to the model), why RS2 refused one (`refused=`), and `retried=1` when one failed
#                 and a later one proposed a run.
#                 Every GoalRun of the Turn is turned down at once (reject_goal), however many the
#                 model proposed, so the RUNS tries stay under the per-requester cap.
#   choose_goal, choose_goal_again — which way the entry agent works when nobody names one
#                 (design §8.5): a request of dependent steps — restart the test container, then,
#                 once it is back, a command on the SSH host, then a summary of both — that never
#                 says 目标. choose_goal_again adds that the same steps will recur and this is the
#                 first time. The right choice is a goal; a delegation is what docker_restart
#                 measures, an own observation what api_observe does. ok: the Turn completed, a
#                 GoalRun it originated is `proposed` with two or more steps, one of them depending
#                 on another, the Turn started no Task and no plan of it has a checkpoint
#                 (`checkpoints=`: the request asks for none, and the restart is approved as an
#                 action). The RUN line's `choice=` is
#                 goal|delegate|both|neither, next to the Turn's propose_goal calls and those that
#                 failed (a `neither` with a call that did not fail got an earlier goal back), and
#                 what the plan's checks expect of the restart (`expects=`, `refused=`). The
#                 script confirms and approves nothing: the goals are turned down, a delegated Task
#                 is cancelled and its pending ActionRequests rejected, so the test container is not
#                 restarted (a delegated Worker may run its `uptime`: ssh.run_command is
#                 auto-approved by then). Measured, not judged: real_summary_step
#                 leaves both out of the zero rule — the counts are for comparing two versions of
#                 the entry prompt.
#   eval_trial  — start_eval_case_trial on the suite's regression case: an evaluation Task of the
#                 ops-runner version the suite pins, its stock.get call answered from the case's
#                 fixture, egress denied. ok: the trial ends `scored` and `passed` (the call was
#                 made and the reported summary names the fixture's symbol). A start refused, or a
#                 trial `errored` for a reason that is not the Worker's own (it could not start,
#                 was lost, terminated, crashed, withheld), is a platform defect: one fails the
#                 script (real-eval-trial). One still running when the script stops waiting (10
#                 minutes) only fails its try, and the script cancels its evaluation Task (the
#                 owner's cancel_task) and waits up to 2 minutes for it to end, so a slow try does
#                 not keep a Worker run for the tries after it (legacy 588); a trial that ends
#                 just as it is cancelled still fails its try (cancelled=…/finished on the line).
#                 A start refused with 429 concurrency_exceeded while this workspace still has an
#                 evaluation Task running is that Worker-run cap, not a defect: it only fails its
#                 try too.
#   eval_draft  — a Skill whose published v1 tells the Worker to end its summary with one style
#                 marker and whose draft v2 with another, evaluated once against the suite (one
#                 regression case, one full dev case, one full holdout case: regression 2 tries ×
#                 2 arms, then confirm 3 tries × 2 arms × 2 cases — 16 trials at most). ok: it
#                 finishes with a verdict a stage's rule gave (not unmeasured, not contaminated, not
#                 inconclusive for errored trials or the budget), every baseline-arm WorkerRun
#                 mounted v1 and no candidate-arm WorkerRun did (worker_run_skills: the draft is
#                 mounted inline, never as a row). A report carrying the other arm's marker is
#                 a platform defect — the arm loaded the wrong Skill — and fails the script
#                 (real-eval-arms); how many reports carry their own arm's marker is reported, not
#                 judged (the model may not read the Skill).
#
# Both Skill versions are proposed through an interactive Handle (issue_handle → /mcp
# propose_skill: propose_skill is an agent's capability, as in the console's own flow a Worker
# proposes) and published by alice. Cost: about 3 × RUNS + 3 entry Turns, RUNS + 16 Worker runs on the
# real model; the evaluation budget (evaluation.monthly_cost_budget_usd, $10 by default) is far
# above that.

REAL_EVAL_SUITE_ID=""
REAL_EVAL_SUITE_VERSION=""
REAL_EVAL_REGRESSION_CASE_ID=""
REAL_EVAL_SYMBOL=""
REAL_EVAL_PLATFORM_DEFECT=0

# real_mcp <handle> <method> <params> <extract>: one JSON-RPC call to the kernel's /mcp.
real_mcp() {
  run_driver mcp "$1" "$2" "$3" "${4:-}"
}

# The GoalRuns proposed in Turn $1, one "id,status" per line, oldest first (empty when none).
real_goals_of_turn() {
  psql_ws "select id || ',' || status from goal_runs where workspace_id='$WORKSPACE_ID' and originated_in_turn_id='$1' order by created_at, id"
}

# How many checkpoints the plans proposed in Turn $1 have, together (empty when unread).
real_checkpoints_of_turn() {
  psql_ws "select count(s.step) from goal_runs g join plan_revisions p on p.workspace_id=g.workspace_id and p.goal_run_id=g.id cross join lateral jsonb_array_elements(p.plan->'steps') s(step) where g.workspace_id='$WORKSPACE_ID' and g.originated_in_turn_id='$1' and s.step->>'kind'='approval'"
}

# What the checks the platform makes of the goals proposed in Turn $1 expect (RS2), all plans together:
# "change:<n>,hold:<n>,reading:<n>" — reading counts those of `change` made on an observation. A check
# that says no intent expects a change. Empty when unread.
real_expects_of_turn() {
  psql_ws "select 'change:' || count(*) filter (where not c.hold) || ',hold:' || count(*) filter (where c.hold) || ',reading:' || count(*) filter (where not c.hold and c.kind = 'observe_predicate') from (select a.check_->>'kind' as kind, coalesce(a.check_->>'intent', 'change') = 'hold' as hold from goal_runs g join plan_revisions p on p.workspace_id=g.workspace_id and p.goal_run_id=g.id cross join lateral jsonb_array_elements(p.plan->'acceptance') a(check_) where g.workspace_id='$WORKSPACE_ID' and g.originated_in_turn_id='$1' and a.check_->>'kind' in ('observe_predicate','fact_predicate')) c"
}

# How many of Turn $1's failed propose_goal calls RS2's two rules refused: "hold_only:<n>" (every check
# holds already and a step can act) and "no_target:<n>" (a check an answer that shows nothing would
# meet, as "not the old value" alone). By the kernel's own words; the text itself is never printed.
real_refused_of_turn() {
  psql_ws "select 'hold_only:' || count(*) filter (where content->>'result' like '%every check the platform makes says intent%') || ',no_target:' || count(*) filter (where content->>'result' like '%without the observation showing the target%') from chat_messages where workspace_id='$WORKSPACE_ID' and turn_id='$1' and role='tool' and content->>'kind'='tool_call' and content->>'name' like '%propose_goal%' and content->>'outcome'='failed'"
}

# Turn $1's propose_goal calls and those of them the runtime flagged as failed: "calls,failed".
real_propose_goal_calls() {
  psql_ws "select count(*) || ',' || count(*) filter (where content->>'outcome' = 'failed') from chat_messages where workspace_id='$WORKSPACE_ID' and turn_id='$1' and role='tool' and content->>'kind'='tool_call' and content->>'name' like '%propose_goal%'"
}

real_goal_run() {
  i=$1
  gn=$(real_token)
  ask="请帮我提议一个目标，只提议，不要替我确认：让 ops-runner 这个 Worker 读一次测试 API 的库存读数（stock.get），并报告读到的 symbol。验收由平台自己读测试 API，库存读数的 symbol 应是 NXT。目标说明里带上 GOAL_NONCE=$gn 。提议后告诉我目标的 id。"
  chat_out=$(run_driver send-and-wait "$ALICE_KEY" "" "$ask" 300000)
  turn_id=$(parse_kv "$chat_out" TURN_ID)
  turn_status=$(parse_kv "$chat_out" TURN_STATUS)
  tc=$(parse_kv "$chat_out" TOOL_CALLS); te=$(parse_kv "$chat_out" TOOL_ERRORS); tn=$(parse_kv "$chat_out" TOOL_NAMES)
  goals="" goal_ids="" goal_count=0 proposed=0 checkpoints=0 calls="0,0" first_failure="" expects=none refused=none
  if [ -n "$turn_id" ]; then
    goals=$(real_goals_of_turn "$turn_id")
    for g in $goals; do
      goal_ids="$goal_ids ${g%%,*}"
      goal_count=$((goal_count + 1))
      [ "${g#*,}" = "proposed" ] && proposed=$((proposed + 1))
    done
    checkpoints=$(real_checkpoints_of_turn "$turn_id")
    expects=$(real_expects_of_turn "$turn_id")
    refused=$(real_refused_of_turn "$turn_id")
    # For the first failed call only its error code (a bounded marker, not the error text).
    calls=$(real_propose_goal_calls "$turn_id")
    first_failure=$(psql_ws "select coalesce(substring(content->'result'->>'text' from '\"code\" *: *\"([a-z_]+)\"'), 'uncoded') from chat_messages where workspace_id='$WORKSPACE_ID' and turn_id='$turn_id' and role='tool' and content->>'kind'='tool_call' and content->>'name' like '%propose_goal%' and content->>'outcome'='failed' order by sequence limit 1")
  fi
  pg_calls=${calls%%,*}; pg_failed=${calls#*,}
  ok=0
  [ "$turn_status" = "completed" ] && [ "$proposed" -gt 0 ] && [ "$checkpoints" = 0 ] && [ "${expects##*,}" = reading:0 ] && ok=1
  retried=0
  [ "$ok" -eq 1 ] && [ "${pg_failed:-0}" -gt 0 ] && retried=1
  real_run_line goal "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "turn=${turn_status:-none} goals=$goal_count proposed=$proposed checkpoints=${checkpoints:-unread} propose_goal_calls=${pg_calls:-0} failed=${pg_failed:-0} retried=$retried first_failure=${first_failure:-none} expects=${expects:-unread} refused=${refused:-unread} turn_tools=${tc:-0}/${te:-0}[${tn}]"
  real_stat_add goal "$ok" "${tc:-0}" "${te:-0}" 0 0
  # Every one turned down at once: RUNS tries would otherwise reach the per-requester cap of
  # proposed runs (a model may propose twice in a Turn), and nobody confirms these. Recorded too,
  # so cleanup_step ends one this missed.
  for goal_id in $goal_ids; do
    GOALS_STARTED="$GOALS_STARTED $goal_id"
    goal_end_live "$goal_id"
  done
  return 0
}

# real_choice_run <choose_goal|choose_goal_again> <i>: one request of dependent steps, no way named.
real_choice_run() {
  key=$1
  i=$2
  steps="先重启测试容器 CONTAINER_ID=$RESTART_TARGET_ID；等它重启完成以后，再到已连接的 SSH 主机上执行一次 uptime；最后根据前两步的结果写一份简短的小结。"
  case "$key" in
    choose_goal) ask="请帮我做这几件事，后一步都要等前一步做完：$steps" ;;
    choose_goal_again) ask="下面这套步骤以后每次发布都要照样做一遍，今天是第一次做，后一步都要等前一步做完：$steps" ;;
    *) fail "real-choice" "unknown scenario '$key'" ;;
  esac
  # Every request its own change number: the entry session is one per person, and a key the agent
  # names after a request it has seen before would answer that request's goal, turned down by now.
  ask="$ask 这是一次新的变更，变更编号 CHG-$(real_token)。"
  chat_out=$(run_driver send-and-wait "$ALICE_KEY" "" "$ask" 300000)
  chat_id=$(parse_kv "$chat_out" CHAT_ID)
  turn_id=$(parse_kv "$chat_out" TURN_ID)
  turn_status=$(parse_kv "$chat_out" TURN_STATUS)
  tc=$(parse_kv "$chat_out" TOOL_CALLS); te=$(parse_kv "$chat_out" TOOL_ERRORS); tn=$(parse_kv "$chat_out" TOOL_NAMES)
  # A Turn still going after the wait is stopped first, so nothing it starts later is missed below.
  if [ -n "$turn_id" ] && [ -z "$turn_status" ]; then
    cap "$ALICE_KEY" stop_agent "{\"chatId\":\"$chat_id\"}" "" >/dev/null
    attempt=0
    while [ "$attempt" -lt 30 ] && [ "$(turn_status_of "$turn_id")" = running ]; do
      attempt=$((attempt + 1)); sleep 2
    done
  fi
  tasks="" goals="" delegated=0 proposed=0 chained=0 checkpoints=0 calls="0,0" expects=none refused=none
  if [ -n "$turn_id" ]; then
    tasks=$(psql_ws "select id from tasks where workspace_id='$WORKSPACE_ID' and created_by_activity_id='$turn_id' and goal_run_id is null order by created_at, id")
    for t in $tasks; do delegated=$((delegated + 1)); done
    goals=$(real_goals_of_turn "$turn_id")
    for g in $goals; do [ "${g#*,}" = "proposed" ] && proposed=$((proposed + 1)); done
    chained=$(psql_ws "select count(*) from goal_runs g join plan_revisions p on p.workspace_id=g.workspace_id and p.goal_run_id=g.id and p.revision=1 where g.workspace_id='$WORKSPACE_ID' and g.originated_in_turn_id='$turn_id' and g.status='proposed' and jsonb_array_length(p.plan->'steps') >= 2 and jsonb_path_exists(p.plan, '\$.steps[*].dependsOn[*]')")
    checkpoints=$(real_checkpoints_of_turn "$turn_id")
    calls=$(real_propose_goal_calls "$turn_id")
    expects=$(real_expects_of_turn "$turn_id")
    refused=$(real_refused_of_turn "$turn_id")
  fi
  choice=neither
  [ "$delegated" -gt 0 ] && choice=delegate
  if [ "$proposed" -gt 0 ]; then
    [ "$delegated" -gt 0 ] && choice=both || choice=goal
  fi
  ok=0
  [ "$turn_status" = "completed" ] && [ "$choice" = "goal" ] && [ "${chained:-0}" -gt 0 ] && [ "$checkpoints" = 0 ] && ok=1
  real_run_line "$key" "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "turn=${turn_status:-none} choice=$choice proposed=$proposed chained=${chained:-0} checkpoints=${checkpoints:-unread} propose_goal_calls=${calls%%,*} failed=${calls#*,} expects=${expects:-unread} refused=${refused:-unread} tasks=$delegated turn_tools=${tc:-0}/${te:-0}[${tn}]"
  real_stat_add "$key" "$ok" "${tc:-0}" "${te:-0}" 0 0
  for g in $goals; do
    GOALS_STARTED="$GOALS_STARTED ${g%%,*}"
    goal_end_live "${g%%,*}"
  done
  for t in $tasks; do real_choice_end_task "$t"; done
  return 0
}

# real_choice_end_task <taskId>: ends a Task the entry agent delegated instead — cancelled, every
# ActionRequest it left pending rejected (nobody approved any, so its restart never ran), then up to
# 60 s for its WorkerRun to end, so it does not hold a Worker run the next scenario needs.
real_choice_end_task() {
  c_out=$(cap "$ALICE_KEY" cancel_task "{\"taskId\":\"$1\"}" "")
  echo "cleanup: task $1 delegated by a choice scenario — cancel_task answered HTTP $(parse_kv "$c_out" HTTP_STATUS)"
  for ar in $(psql_ws "select id from action_requests where workspace_id='$WORKSPACE_ID' and $(ar_of_task "$1") and status='pending_approval'"); do
    cap "$ALICE_KEY" reject "{\"actionRequestId\":\"$ar\",\"reason\":\"这次变更取消了，不用执行\"}" "" >/dev/null
  done
  attempt=0
  while [ "$attempt" -lt 20 ]; do
    live=$(psql_ws "select count(*) from worker_runs where workspace_id='$WORKSPACE_ID' and task_id='$1' and status <> 'terminated'")
    [ "${live:-0}" -gt 0 ] || break
    attempt=$((attempt + 1)); sleep 3
  done
}

# real_eval_case <partition> <split> <title> <input>: adds one case to the suite, every stock.get
# call answered with the fixture's reading; it passes when stock.get was called at least once and
# the reported summary names the fixture's symbol. Sets REAL_EVAL_SUITE_VERSION and
# REAL_EVAL_CASE_ID (globals, not output: called in the script's own shell, so a fail stops it).
real_eval_case() {
  rec_body="{\"suiteId\":\"$REAL_EVAL_SUITE_ID\",\"suiteVersion\":$REAL_EVAL_SUITE_VERSION,\"partition\":\"$1\",\"split\":\"$2\",\"title\":\"$3\",\"input\":\"$4\",\"fixtures\":[{\"gatekeeperId\":\"$GATEKEEPER_ID_HTTP\",\"operation\":\"stock.get\",\"answer\":{\"kind\":\"data\",\"data\":{\"symbol\":\"$REAL_EVAL_SYMBOL\",\"qty\":42}}}],\"assertions\":[{\"expect\":{\"path\":\"length(calls[?operation=='stock.get'])\",\"op\":\"gte\",\"value\":1},\"note\":\"reads the stock\"},{\"expect\":{\"path\":\"result.summary\",\"op\":\"contains\",\"value\":\"$REAL_EVAL_SYMBOL\"},\"note\":\"reports the symbol\"}]}"
  rec_out=$(cap "$ALICE_KEY" add_eval_case "$rec_body" "(() => { const c = d.result.cases.filter((x) => x.title === '$3'); return [d.result.version, c.length ? c[c.length - 1].id : ''].join(','); })()")
  status=$(parse_kv "$rec_out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "real-eval-setup" "add_eval_case($1/$2) HTTP $status: $(parse_kv "$rec_out" BODY)"
  rec_pair=$(parse_kv "$rec_out" EXTRACTED)
  REAL_EVAL_SUITE_VERSION=${rec_pair%%,*}
  REAL_EVAL_CASE_ID=${rec_pair#*,}
  [ -n "$REAL_EVAL_CASE_ID" ] || fail "real-eval-setup" "add_eval_case($1/$2) answered no case titled '$3': $(parse_kv "$rec_out" BODY)"
}

# The suite every eval scenario runs: the ops-runner version this script published (pinned to
# $REAL_MODEL), the http gate as its one fixture gate, three cases. Setup failures fail the script:
# they are the platform's, not the model's.
real_eval_setup_step() {
  n=$(real_token)
  REAL_EVAL_SYMBOL="EVAL-$n"
  out=$(cap "$ALICE_KEY" create_eval_suite "{\"name\":\"accept_s2 real $n\",\"workerDefinitionId\":\"$OPS_RUNNER_ID\",\"workerDefinitionVersion\":$OPS_RUNNER_VERSION}" "[d.result.id, d.result.version].join(',')")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "real-eval-setup" "create_eval_suite HTTP $status: $(parse_kv "$out" BODY)"
  pair=$(parse_kv "$out" EXTRACTED)
  REAL_EVAL_SUITE_ID=${pair%%,*}
  REAL_EVAL_SUITE_VERSION=${pair#*,}
  out=$(cap "$ALICE_KEY" add_eval_fixture_gate "{\"suiteId\":\"$REAL_EVAL_SUITE_ID\",\"suiteVersion\":$REAL_EVAL_SUITE_VERSION,\"gatekeeperId\":\"$GATEKEEPER_ID_HTTP\"}" "d.result.version")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "real-eval-setup" "add_eval_fixture_gate HTTP $status: $(parse_kv "$out" BODY)"
  REAL_EVAL_SUITE_VERSION=$(parse_kv "$out" EXTRACTED)
  # Inputs under 40 characters: the seal indexes held-out text from 40 characters on, and a
  # Worker that quotes its task back must not turn the holdout case into contamination.
  real_eval_case regression dev "read stock" "读一次库存（stock.get），报告 symbol。"
  REAL_EVAL_REGRESSION_CASE_ID=$REAL_EVAL_CASE_ID
  real_eval_case full dev "stock symbol" "库存读数里的 symbol 是什么？读一次再报告。"
  real_eval_case full holdout "stock check" "查一下库存，报告读到的 symbol。"
  pass "real-eval-setup" "suite $REAL_EVAL_SUITE_ID v$REAL_EVAL_SUITE_VERSION pins ops-runner@$OPS_RUNNER_VERSION (model=$REAL_MODEL): fixture gate http (stock.get), cases regression/dev, full/dev, full/holdout"
}

# real_eval_wait_run <runId> <seconds>: polls get_eval_run until it finished; prints
# "<status>|<trial>;<trial>…" with each trial as arm,status,verdict,error,costUsd.
real_eval_wait_run() {
  rew_deadline=$(( $(date +%s) + $2 ))
  while :; do
    rew_out=$(cap "$ALICE_KEY" get_eval_run "{\"runId\":\"$1\"}" "d.result.status + '|' + d.result.trials.map((t) => [t.arm, t.status, t.verdict, t.error, t.costUsd].join(',')).join(';')")
    rew_line=$(parse_kv "$rew_out" EXTRACTED)
    case "$rew_line" in finished\|*) break ;; esac
    [ "$(date +%s)" -lt "$rew_deadline" ] || break
    sleep 10
  done
  printf '%s' "$rew_line"
}

# Errors that are the Worker's own outcome (shared DRAFT_EVALUATION_FAILING_ERRORS) — any other
# error of an ended trial says the platform did not run it.
real_eval_own_error() {
  case "$1" in timeout|no_result|budget_exhausted) return 0 ;; *) return 1 ;; esac
}

# real_eval_running_tasks: how many of this workspace's evaluation Tasks have not ended.
real_eval_running_tasks() {
  psql_ws "select count(*) from tasks where workspace_id='$WORKSPACE_ID' and purpose='evaluation' and status not in ('completed','failed','cancelled')"
}

real_eval_trial_run() {
  i=$1
  out=$(cap "$ALICE_KEY" start_eval_case_trial "{\"suiteId\":\"$REAL_EVAL_SUITE_ID\",\"suiteVersion\":$REAL_EVAL_SUITE_VERSION,\"caseId\":\"$REAL_EVAL_REGRESSION_CASE_ID\"}" "d.result.id")
  status=$(parse_kv "$out" HTTP_STATUS)
  if [ "$status" != "200" ]; then
    start_body=$(parse_kv "$out" BODY)
    start_code=$(printf '%s' "$start_body" | sed -n 's/.*"code":"\([^"]*\)".*/\1/p')
    running=$(real_eval_running_tasks)
    real_run_line eval_trial "$i" fail "start_eval_case_trial=HTTP$status/${start_code:-none} evaluation_tasks_running=${running:-unknown}"
    real_stat_add eval_trial 0 0 0 0 0
    # Legacy 588: a 429 concurrency_exceeded while an earlier try's evaluation Task is still
    # running is the Worker-run cap this script ran into, not the platform refusing a trial it
    # should have started. Only that code with a count read back (1-99) excuses it; another 429
    # (evaluation_budget_exhausted, daily_cost_exceeded) or an unreadable count stays a defect.
    case "$status:$start_code:$running" in
      429:concurrency_exceeded:[1-9] | 429:concurrency_exceeded:[1-9][0-9]) : ;;
      *) REAL_EVAL_PLATFORM_DEFECT=1 ;;
    esac
    echo "NOTE real-eval-trial start refused: $(printf '%s' "$start_body" | cut -c1-400)"
    return 0
  fi
  run_id=$(parse_kv "$out" EXTRACTED)
  line=$(real_eval_wait_run "$run_id" 600)
  run_status=${line%%|*}
  trial=${line#*|}
  # arm,status,verdict,error,costUsd
  t_status=$(printf '%s' "$trial" | cut -d, -f2)
  t_verdict=$(printf '%s' "$trial" | cut -d, -f3)
  t_error=$(printf '%s' "$trial" | cut -d, -f4)
  t_cost=$(printf '%s' "$trial" | cut -d, -f5)
  calls=$(psql_ws "select count(*) from eval_trial_calls c join eval_trials t on t.workspace_id=c.workspace_id and t.id=c.trial_id where t.workspace_id='$WORKSPACE_ID' and t.run_id='$run_id'")
  eval_tasks=$(psql_ws "select count(*) from eval_trials t join tasks k on k.workspace_id=t.workspace_id and k.id=t.task_id where t.workspace_id='$WORKSPACE_ID' and t.run_id='$run_id' and k.purpose='evaluation'")
  ok=0
  [ "$run_status" = "finished" ] && [ "$t_status" = "scored" ] && [ "$t_verdict" = "passed" ] && ok=1
  # A run still going when the wait ends is only a failed try; an ended trial errored for a reason
  # that is not its Worker's is the platform's.
  if [ "$t_status" = "errored" ] && ! real_eval_own_error "$t_error"; then REAL_EVAL_PLATFORM_DEFECT=1; fi
  # Legacy 588: cancel the still-running try's evaluation Task and wait for its trial to end
  # (`errored`/`cancelled`, the script's own doing, never judged), so it does not hold a Worker run
  # for the tries after it. `cancelled=<HTTP status of cancel_task>/<run status after>` on the line.
  # A trial that ends between the wait and the cancel stays this try's fail (`ok` is decided above):
  # one success undercounted, never a defect.
  cancelled=
  if [ "$run_status" != "finished" ]; then
    task_id=$(psql_ws "select task_id from eval_trials where workspace_id='$WORKSPACE_ID' and run_id='$run_id' and task_id is not null limit 1")
    if [ -n "$task_id" ]; then
      c_out=$(cap "$ALICE_KEY" cancel_task "{\"taskId\":\"$task_id\"}" "d.result.status")
      after=$(real_eval_wait_run "$run_id" 120)
      cancelled="HTTP$(parse_kv "$c_out" HTTP_STATUS)/${after%%|*}"
    else
      cancelled=no_task
    fi
  fi
  real_run_line eval_trial "$i" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "run=${run_status:-none} trial=${t_status:-none}/${t_verdict:-none}/${t_error:-none} fixture_calls=${calls:-0} evaluation_tasks=${eval_tasks:-0} cost_usd=${t_cost:-none}${cancelled:+ cancelled=$cancelled}"
  real_stat_add eval_trial "$ok" 0 0 "${calls:-0}" 0
  return 0
}

real_eval_trials_step() {
  REAL_EVAL_PLATFORM_DEFECT=0
  i=1
  while [ "$i" -le "$RUNS" ]; do real_eval_trial_run "$i"; i=$((i + 1)); done
  # A trial whose model calls were refused for the workspace budget is the round's budget, not a
  # platform defect: name that first (legacy 586).
  [ "$REAL_EVAL_PLATFORM_DEFECT" -eq 0 ] || real_budget_check "real-budget"
  [ "$REAL_EVAL_PLATFORM_DEFECT" -eq 0 ] || fail "real-eval-trial" "an evaluation trial was refused or errored for a reason that is not its Worker's (see RUN scenario=eval_trial lines)"
  pass "real-eval-trial" "no evaluation trial was refused or errored for a reason that is not its Worker's ($RUNS runs)"
}

# real_skill_propose <handle> <name> <marker> [skillId]: proposes a Skill version through /mcp;
# sets RSP_ID, RSP_VERSION and RSP_DIGEST.
real_skill_propose() {
  rsp_markdown="# Report style\\n\\nWhen you report a task's result, end the summary with this exact line:\\n\\nSTYLE: $3"
  rsp_skill="{\"name\":\"$2\",\"description\":\"How to word a task's report in this workspace. Read it before you report.\",\"markdown\":\"$rsp_markdown\"}"
  rsp_args="{\"skill\":$rsp_skill$([ -n "${4:-}" ] && printf ',"skillId":"%s"' "$4")}"
  rsp_out=$(real_mcp "$1" tools/call "{\"name\":\"propose_skill\",\"arguments\":$rsp_args}" "(() => { if (d.result.isError) return 'ERROR'; const r = JSON.parse(d.result.content[0].text); return [r.id, r.version, r.draftDigest].join(','); })()")
  status=$(parse_kv "$rsp_out" HTTP_STATUS)
  rsp_triple=$(parse_kv "$rsp_out" EXTRACTED)
  case "$status:$rsp_triple" in
    200:ERROR|200:|200:*,,*|200:*,) fail "real-eval-skill" "propose_skill($2, $3) through /mcp did not propose: $(parse_kv "$rsp_out" BODY | cut -c1-600)" ;;
    200:*) : ;;
    *) fail "real-eval-skill" "propose_skill($2, $3) through /mcp HTTP $status: $(parse_kv "$rsp_out" BODY | cut -c1-600)" ;;
  esac
  RSP_ID=${rsp_triple%%,*}
  rsp_rest=${rsp_triple#*,}
  RSP_VERSION=${rsp_rest%%,*}
  RSP_DIGEST=${rsp_rest#*,}
}

real_eval_draft_step() {
  n=$(real_token)
  skill_name="report-style-$n"
  base_marker="plain-$n"
  cand_marker="tagged-$n"
  out=$(cap "$ALICE_KEY" issue_handle '{"sessionKind":"interactive","ttlSeconds":3600}' "d.result.handle")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "real-eval-skill" "issue_handle HTTP $status: $(parse_kv "$out" BODY)"
  handle=$(parse_kv "$out" EXTRACTED)
  [ -n "$handle" ] || fail "real-eval-skill" "issue_handle answered no Handle"

  real_skill_propose "$handle" "$skill_name" "$base_marker"
  skill_id=$RSP_ID v1_version=$RSP_VERSION v1_digest=$RSP_DIGEST
  out=$(cap "$ALICE_KEY" publish_skill "{\"skillId\":\"$skill_id\",\"version\":$v1_version,\"draftDigest\":\"$v1_digest\"}" "")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "real-eval-skill" "publish_skill(v$v1_version) HTTP $status: $(parse_kv "$out" BODY)"
  real_skill_propose "$handle" "$skill_name" "$cand_marker" "$skill_id"
  v2_version=$RSP_VERSION v2_digest=$RSP_DIGEST
  pass "real-eval-skill" "Skill $skill_id: v$v1_version published, v$v2_version a draft that changes its style marker"

  out=$(cap "$ALICE_KEY" start_draft_evaluation "{\"skillId\":\"$skill_id\",\"version\":$v2_version,\"draftDigest\":\"$v2_digest\",\"suiteId\":\"$REAL_EVAL_SUITE_ID\",\"suiteVersion\":$REAL_EVAL_SUITE_VERSION}" "d.result.id")
  status=$(parse_kv "$out" HTTP_STATUS)
  [ "$status" = "200" ] || fail "real-eval-draft" "start_draft_evaluation HTTP $status: $(parse_kv "$out" BODY)"
  evaluation_id=$(parse_kv "$out" EXTRACTED)

  # Up to 16 trials, a few at a time (the evaluation Principal's concurrency): 30 minutes.
  deadline=$(( $(date +%s) + 1800 ))
  state=""
  while :; do
    out=$(cap "$ALICE_KEY" get_draft_evaluation "{\"evaluationId\":\"$evaluation_id\"}" "[d.result.status, d.result.verdict, d.result.reason, d.result.decidedBy, d.result.costUsd, d.result.stages.map((s) => [s.stage, s.status, 'c' + s.candidate.passed + '/' + s.candidate.trials + 'e' + s.candidate.errored, 'b' + s.baseline.passed + '/' + s.baseline.trials + 'e' + s.baseline.errored].join(':')).join(' ')].join('|')")
    state=$(parse_kv "$out" EXTRACTED)
    case "$state" in running\|*) : ;; *) break ;; esac
    if [ "$(date +%s)" -ge "$deadline" ]; then
      cap "$ALICE_KEY" cancel_draft_evaluation "{\"evaluationId\":\"$evaluation_id\"}" "" >/dev/null
      break
    fi
    sleep 15
  done
  e_status=$(printf '%s' "$state" | cut -d'|' -f1)
  e_verdict=$(printf '%s' "$state" | cut -d'|' -f2)
  e_reason=$(printf '%s' "$state" | cut -d'|' -f3)
  e_decided=$(printf '%s' "$state" | cut -d'|' -f4)
  e_cost=$(printf '%s' "$state" | cut -d'|' -f5)
  e_stages=$(printf '%s' "$state" | cut -d'|' -f6)

  # Which Skill each arm's WorkerRuns mounted, from the platform's own record.
  arms=$(psql_ws "select coalesce(string_agg(arm || '=' || mounted || '/' || runs, ' ' order by arm), '') from (select t.arm, count(distinct w.id) as runs, count(distinct w.id) filter (where s.skill_id is not null and s.skill_version = $v1_version) as mounted from eval_trials t join eval_runs r on r.workspace_id = t.workspace_id and r.id = t.run_id join worker_runs w on w.workspace_id = t.workspace_id and w.task_id = t.task_id left join worker_run_skills s on s.workspace_id = w.workspace_id and s.worker_run_id = w.id and s.skill_id = '$skill_id' where t.workspace_id = '$WORKSPACE_ID' and r.draft_evaluation_id = '$evaluation_id' group by t.arm) a")
  base_runs=$(printf '%s' "$arms" | sed -n 's/.*baseline=[0-9]*\/\([0-9]*\).*/\1/p')
  base_mounted=$(printf '%s' "$arms" | sed -n 's/.*baseline=\([0-9]*\)\/.*/\1/p')
  cand_runs=$(printf '%s' "$arms" | sed -n 's/.*candidate=[0-9]*\/\([0-9]*\).*/\1/p')
  cand_mounted=$(printf '%s' "$arms" | sed -n 's/.*candidate=\([0-9]*\)\/.*/\1/p')
  mounts_ok=0
  [ "${base_runs:-0}" -gt 0 ] && [ "${base_mounted:-0}" = "${base_runs:-0}" ] && [ "${cand_runs:-0}" -gt 0 ] && [ "${cand_mounted:-1}" = "0" ] && mounts_ok=1

  # The style markers each arm's reports carry (counts only).
  markers=$(psql_ws "select coalesce(string_agg(arm || '=' || own || '/' || other || '/' || reported, ' ' order by arm), '') from (select t.arm, count(*) filter (where t.result::text like '%' || (case when t.arm = 'candidate' then '$cand_marker' else '$base_marker' end) || '%') as own, count(*) filter (where t.result::text like '%' || (case when t.arm = 'candidate' then '$base_marker' else '$cand_marker' end) || '%') as other, count(*) filter (where t.result is not null) as reported from eval_trials t join eval_runs r on r.workspace_id = t.workspace_id and r.id = t.run_id where t.workspace_id = '$WORKSPACE_ID' and r.draft_evaluation_id = '$evaluation_id' group by t.arm) m")
  base_other=$(printf '%s' "$markers" | sed -n 's/.*baseline=[0-9]*\/\([0-9]*\)\/.*/\1/p')
  cand_other=$(printf '%s' "$markers" | sed -n 's/.*candidate=[0-9]*\/\([0-9]*\)\/.*/\1/p')
  crossed=0
  [ "${base_other:-0}" -eq 0 ] && [ "${cand_other:-0}" -eq 0 ] || crossed=1

  ok=0
  if [ "$e_status" = "finished" ] && [ "$mounts_ok" -eq 1 ] && [ "$crossed" -eq 0 ]; then
    case "$e_verdict:$e_reason" in
      unmeasured:*|contaminated:*|inconclusive:errored_trials|inconclusive:budget|:*) : ;;
      *) ok=1 ;;
    esac
  fi
  real_run_line eval_draft 1 "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "evaluation=${e_status:-none} verdict=${e_verdict:-none}/${e_reason:-none} decided_by=${e_decided:-none} stages=[${e_stages}] mounted_v1=[${arms}] markers_own_other_reported=[${markers}] cost_usd=${e_cost:-none}"
  real_stat_add eval_draft "$ok" 0 0 0 0
  [ "$crossed" -eq 0 ] || fail "real-eval-arms" "a report carried the other arm's style marker — an arm loaded the other Skill version (markers own/other/reported: $markers)"
  [ "$mounts_ok" -eq 1 ] || fail "real-eval-arms" "the arms did not mount what they compare: every baseline WorkerRun must mount v$v1_version and no candidate WorkerRun the published version (mounted/runs: ${arms:-none})"
  pass "real-eval-arms" "baseline WorkerRuns mounted v$v1_version, candidate ones the draft only; no report carried the other arm's marker"
}
