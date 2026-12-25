# scripts/lib/accept-s2-real-reask.sh — legacy 1191: a chat goes on after its history broke. Run by
# scripts/accept_s2.sh with --real (real_reask_step, after the image scenario), once whatever --runs
# says; POSIX sh, same conventions (cap, parse_kv, run_driver, no temp file, no jq).
#
# A model may tie its reasoning to the conversation it was produced in and refuse (HTTP 400) a
# request whose earlier part changed. A system switched on for the agent changes the tool list, which
# comes first in every request, so such a chat is refused once; the platform then marks a cut in the
# session, leaves the reasoning before it out and asks again. Only a real provider makes this check, so only this
# scenario can say whether it accepts the second request.
#
# What happens: bob has the docker gate off for his agent (My Agent, excludedGatekeepers) and gives it a
# codeword and a question it has to reason about; he turns the gate back on; in the same Chat he asks
# for the codeword and one read through that gate. A Grant would not do: the tools for reading follow
# what the workspace has published, not who holds the gate. The docker gate and not the http one: that
# one keeps a credential per person and only alice stored hers, so bob's read is answered 424. The tool
# list is read when a Turn starts, so the break is at the second Turn's first request. A break between
# two calls of one Turn (compaction, images past the budget) is not exercised here.
#
# ok: that Turn completed, its reply has the codeword and the gate was read, and the session file
# holds exactly one refusal, one cut (reason `refused`) and an answer after it.
# model_miss: the platform did all of that and the Turn was answered, but the model left out the
# codeword or the read. Named in the REAL line; it does not fail the run.
# read_error: the same, but the model did ask the gate and was answered with an error; the RUN and REAL
# lines carry its code (`read_error=`). Not the model's doing, and not a pass; it does not fail the run.
# not_exercised: the first Turn left no signed reasoning (asked twice at most), or the model answered
# without refusing anything. Neither says the platform works with a model that checks, so the REAL
# line then reads 0/0 and names why; it does not fail the run, and it is not a pass.
#
# Then the same Chat goes on for two more Turns with nothing switched (real_next_turn): what a
# provider's cache holds of a conversation is only read back when the next request repeats it from
# its beginning, so each Turn's first call should read all the call before it read and wrote. A Fact
# is recorded before the first of the two, so that its context changed; nothing changes before the
# second. Every other scenario starts a Chat of its own and says nothing about this. Reported
# (RUN scenario=next_turn), never judged: a provider may drop a cache, or not count one.

REASK_WHY="not run"
REASK_NOT_OK=""

# bob's own exclusion list, $1 a JSON array of gate ids: which gates his agent is not offered.
reask_exclude() {
  rk_x=$(cap "$BOB_KEY" set_agent_profile "{\"excludedGatekeepers\":$1}" "")
  [ "$(parse_kv "$rk_x" HTTP_STATUS)" = "200" ] || fail "real-reask-tools" "set_agent_profile(excludedGatekeepers=$1) for bob HTTP $(parse_kv "$rk_x" HTTP_STATUS): $(parse_kv "$rk_x" BODY)"
}

# How many gate tools bob's agent was last given, from its container's own log.
reask_gate_tools() {
  docker logs "nexttime-entry-$BOB_PRINCIPAL_ID" </dev/null 2>&1 |
    sed -n 's/.*check=tool_projection result=changed .*gate_tools=\([0-9]*\).*/\1/p' | tail -1
}

# Counts from bob's session file of Chat $1: sets RK_SIGNED RK_REFUSED RK_CUTS RK_REASONS RK_ANSWERED,
# all empty when the file cannot be read.
reask_session() {
  RK_SIGNED=""; RK_REFUSED=""; RK_CUTS=""; RK_REASONS=""; RK_ANSWERED=""
  rk_file="${NEXTTIME_DATA}/workspaces/${BOB_PRINCIPAL_ID}/.pi/sessions/chat-$1.jsonl"
  [ -f "$rk_file" ] || return 0
  rk_out=$(run_driver_mount "$rk_file" session-cuts /tmp/mounted)
  RK_SIGNED=$(parse_kv "$rk_out" SIGNED_THINKING)
  RK_REFUSED=$(parse_kv "$rk_out" REFUSED)
  RK_CUTS=$(parse_kv "$rk_out" CUTS)
  RK_REASONS=$(parse_kv "$rk_out" CUT_REASONS)
  RK_ANSWERED=$(parse_kv "$rk_out" ANSWERED_AFTER_CUT)
}

# The outcome from what was seen: $1 second Turn's status, $2 codeword in the reply (1/0), $3 reads
# through the gate, $4 the code a read through a gate was refused or failed with (empty: none), then
# the session's counts in RK_*. Prints ok | model_miss | read_error | fail | not_exercised.
reask_outcome() {
  if [ -z "$RK_CUTS" ]; then echo fail; return 0; fi
  if [ "$RK_CUTS" -eq 0 ] && [ "$RK_REFUSED" -eq 0 ] && [ "$1" = completed ]; then
    echo not_exercised; return 0
  fi
  if [ "$1" = completed ] && [ "$RK_REFUSED" -eq 1 ] && [ "$RK_CUTS" -eq 1 ] &&
    [ "$RK_REASONS" = refused ] && [ "$RK_ANSWERED" -eq 1 ]; then
    if [ "$2" -eq 1 ] && [ "$3" -ge 1 ]; then echo ok
    elif [ "$3" -eq 0 ] && [ -n "$4" ]; then echo read_error
    else echo model_miss; fi
    return 0
  fi
  echo fail
}

# The code the kernel answered Turn $1's failed gate reads with, from its access log (the Turn's id is
# the correlation id of the calls its agent makes). Empty when none failed.
reask_read_error() {
  [ -n "$1" ] || return 0
  docker compose logs --no-color --no-log-prefix --since 15m kernel </dev/null 2>/dev/null |
    grep -F "\"$1\"" | grep -F '"capability":"observe_operation"' |
    sed -n 's/.*"code":"\([a-z0-9_]*\)".*/\1/p' | sort -u | paste -sd, -
}

real_reask_step() {
  # The read bob's agent is asked for has to work for bob, or a read that failed would be put down to
  # the model.
  rk_out=$(cap "$BOB_KEY" observe_operation "{\"gatekeeperId\":\"$GATEKEEPER_ID_DOCKER\",\"operation\":\"container.inspect\",\"params\":{\"id\":\"$RESTART_TARGET_ID\"}}" "")
  [ "$(parse_kv "$rk_out" HTTP_STATUS)" = "200" ] || fail "real-reask-read" "bob's own read through the docker gate HTTP $(parse_kv "$rk_out" HTTP_STATUS): $(parse_kv "$rk_out" BODY)"
  reask_exclude "[\"$GATEKEEPER_ID_DOCKER\"]"
  rk_code="reask-$(real_token)"
  rk_out1=$(run_driver send-and-wait "$BOB_KEY" "" "请记住这个暗号：$rk_code 。再算一道题：500 以内恰好有 6 个正因数的正整数有几个？仔细推理，最后只回复「记住了」和这道题的答案。" 240000)
  rk_chat=$(parse_kv "$rk_out1" CHAT_ID)
  rk_t1=$(parse_kv "$rk_out1" TURN_STATUS)
  if [ -z "$rk_chat" ] || [ "$rk_t1" != completed ]; then
    real_run_line reask 1 fail "turns=${rk_t1:-none},none (the first Turn did not complete)"
    real_stat_add reask 0 0 0 0 0
    reask_exclude '[]'
    return 0
  fi
  reask_session "$rk_chat"
  if [ "${RK_SIGNED:-0}" -eq 0 ]; then
    run_driver send-and-wait "$BOB_KEY" "$rk_chat" "再算一道，同样仔细推理：1000 以内恰好有 8 个正因数的正整数有几个？只回复答案。" 240000 >/dev/null
    reask_session "$rk_chat"
  fi
  rk_signed=${RK_SIGNED:-unread}

  rk_tools1=$(reask_gate_tools)
  reask_exclude '[]'
  rk_reads="select count(*) from audit_records where workspace_id='$WORKSPACE_ID' and action='observe_operation' and actor_principal_id='$BOB_PRINCIPAL_ID' and payload->'params'->>'gatekeeperId'='$GATEKEEPER_ID_DOCKER' and coalesce(payload->>'outcome','') <> 'refused'"
  rk_before=$(psql_ws "$rk_reads")
  rk_out2=$(run_driver send-and-wait "$BOB_KEY" "$rk_chat" "我让你记住的暗号是什么？另外用你自己的 docker 观察工具直接看一次容器 accept-s2-restart-target 现在是什么运行状态，不要派 Worker，两样一起告诉我。" 240000)
  rk_t2=$(parse_kv "$rk_out2" TURN_STATUS)
  rk_recalled=0
  case "$(chat_last_assistant_text "$BOB_KEY" "$rk_chat")" in *"$rk_code"*) rk_recalled=1 ;; esac
  rk_after=$(psql_ws "$rk_reads")
  rk_read=$(( ${rk_after:-0} - ${rk_before:-0} ))
  rk_tools2=$(reask_gate_tools)
  reask_session "$rk_chat"
  rk_error=$(reask_read_error "$(parse_kv "$rk_out2" TURN_ID)")
  rk_outcome=$(reask_outcome "${rk_t2:-none}" "$rk_recalled" "$rk_read" "$rk_error")
  real_run_line reask 1 "$rk_outcome" "turns=$rk_t1,${rk_t2:-none} signed=$rk_signed gate_tools=${rk_tools1:-none},${rk_tools2:-none} refused=${RK_REFUSED:-unread} cuts=${RK_CUTS:-unread}[${RK_REASONS}] answered_after_cut=${RK_ANSWERED:-unread} recalled=$rk_recalled gate_reads=$rk_read read_error=${rk_error:-none}"
  # What the platform's own log says of the refusal (status code and error class, no text): the one
  # place that tells "not recognized as this refusal" from "asked again and refused again".
  docker logs "nexttime-entry-$BOB_PRINCIPAL_ID" </dev/null 2>&1 | grep 'check=reasoning_cut' |
    cut -c1-300 | tail -5 | sed 's/^/DIAG reask-log /'
  rk_tc=$(parse_kv "$rk_out2" TOOL_CALLS); rk_te=$(parse_kv "$rk_out2" TOOL_ERRORS)
  case "$rk_outcome" in
    ok) real_stat_add reask 1 "${rk_tc:-0}" "${rk_te:-0}" 0 0 ;;
    model_miss) real_stat_add reask 0 "${rk_tc:-0}" "${rk_te:-0}" 0 0; REASK_NOT_OK="the model left out the codeword or the read" ;;
    read_error) real_stat_add reask 0 "${rk_tc:-0}" "${rk_te:-0}" 0 0; REASK_NOT_OK="the model asked the gate and was answered $rk_error" ;;
    not_exercised)
      REASK_WHY="the model refused nothing"
      [ "$rk_signed" != 0 ] || REASK_WHY="the model left no signed reasoning"
      [ "$rk_tools1" != "$rk_tools2" ] || REASK_WHY="the tool list did not change"
      ;;
    *) real_stat_add reask 0 "${rk_tc:-0}" "${rk_te:-0}" 0 0 ;;
  esac
  [ "$rk_t2" != completed ] || real_next_turn
  return 0
}

# bob's entry calls that were answered, for real_next_turn's queries.
next_turn_calls() {
  printf '%s' "select u.started_at, coalesce(u.cache_read_tokens,0) as r, coalesce(u.cache_write_tokens,0) as w from llm_usage u join sessions s on s.workspace_id=u.workspace_id and s.id=u.session_id where u.workspace_id='$WORKSPACE_ID' and s.principal_id='$BOB_PRINCIPAL_ID' and s.kind='entry' and u.status in ('completed','client_closed')"
}

# One more Turn of $rk_chat. Sets NT_AT (the database's time before it), NT_STATUS and NT_CONTEXT
# (what the entry agent's own log says of its live context when the Turn began).
next_turn_send() {
  NT_AT=$(psql_ws "select clock_timestamp()")
  NT_STATUS=$(parse_kv "$(run_driver send-and-wait "$BOB_KEY" "$rk_chat" "$1" 240000)" TURN_STATUS)
  NT_CONTEXT=$(docker logs "nexttime-entry-$BOB_PRINCIPAL_ID" </dev/null 2>&1 |
    sed -n 's/.*check=live_context result=\([a-z]*\) at=run_start.*/\1/p' | tail -1)
}

# What the cache held after the last call before $1 (read + written), and what the first call from
# $1 on read and wrote: `held|read|written`, empty until that call's usage has arrived.
next_turn_cache() {
  psql_ws "with calls as ($(next_turn_calls)) select p.r + p.w, f.r, f.w from (select * from calls where started_at < '$1' order by started_at desc limit 1) p, (select * from calls where started_at >= '$1' order by started_at limit 1) f"
}

real_next_turn() {
  nt_from=$(psql_ws "select id from objects where workspace_id='$WORKSPACE_ID' and object_type='Gatekeeper' order by created_at limit 1")
  nt_to=$(psql_ws "select id from objects where workspace_id='$WORKSPACE_ID' and object_type='ConnectedSystem' order by created_at limit 1")
  nt_out=$(cap "$ALICE_KEY" assert_fact "{\"sourceObjectId\":\"$nt_from\",\"targetObjectId\":\"$nt_to\",\"linkType\":\"observed\",\"properties\":{\"accept_s2\":\"next_turn\"}}" "")
  nt_fact=$(parse_kv "$nt_out" HTTP_STATUS)
  next_turn_send "只回复这段对话最开始让你记住的暗号，不要用工具。"
  nt_at1=$NT_AT; nt_s1=$NT_STATUS; nt_c1=$NT_CONTEXT
  next_turn_send "再回复一次同一个暗号，不要用工具。"
  nt_at2=$NT_AT
  # llm-proxy reports usage in batches.
  nt_n=0
  while nt_2=$(next_turn_cache "$nt_at2"); [ -z "$nt_2" ] && [ "$nt_n" -lt 20 ]; do
    nt_n=$((nt_n + 1)); sleep 3
  done
  nt_1=$(next_turn_cache "$nt_at1")
  nt_outcome=$(printf '%s\n%s\n' "$nt_1" "$nt_2" | awk -F'|' '
    NF < 3 || $1 == 0 { missing = 1; next }
    $2 < $1 { miss = 1 }
    END { print (missing ? "not_measured" : miss ? "cache_miss" : "ok") }')
  real_run_line next_turn 1 "$nt_outcome" "turns=${nt_s1:-none},${NT_STATUS:-none} fact_http=${nt_fact:-none} context=${nt_c1:-none},${NT_CONTEXT:-none} held|read|written=${nt_1:-none},${nt_2:-none}"
}

# The scenario's REAL line; returns 1 when it ran and did not succeed.
real_reask_summary() {
  if [ "${REAL_N_reask:-0}" -gt 0 ]; then
    printf 'REAL scenario=reask ok=%s/%s turn_tool_calls=%s turn_tool_errors=%s worker_tool_calls=0 worker_tool_errors=0%s\n' "${REAL_OK_reask:-0}" "${REAL_N_reask:-0}" "${REAL_TC_reask:-0}" "${REAL_TE_reask:-0}" "${REASK_NOT_OK:+ (the platform asked again and the Turn was answered; $REASK_NOT_OK)}"
    [ "${REAL_OK_reask:-0}" -gt 0 ] || [ -n "$REASK_NOT_OK" ]
    return
  fi
  echo "REAL scenario=reask ok=0/0 turn_tool_calls=0 turn_tool_errors=0 worker_tool_calls=0 worker_tool_errors=0 (not exercised: $REASK_WHY — says nothing about a model that checks its history)"
}
