# scripts/lib/accept-s2-real-reask.sh — legacy 1191: a chat goes on after its history broke. Run by
# scripts/accept_s2.sh with --real (real_reask_step, after the image scenario), once whatever --runs
# says; POSIX sh, same conventions (cap, parse_kv, run_driver, no temp file, no jq).
#
# A model may tie its reasoning to the conversation it was produced in and refuse (HTTP 400) a
# request whose earlier part changed. Connecting a system changes the tool list, which comes first in
# every request, so such a chat is refused once; the platform then marks a cut in the session, leaves
# the reasoning before it out and asks again. Only a real provider makes this check, so only this
# scenario can say whether it accepts the second request.
#
# What happens: bob, who holds no gate, gives the entry agent a codeword and a question it has to
# reason about; the http gate is granted to him; in the same Chat he asks for the codeword and one
# read through that gate. The tool list is read when a Turn starts, so the break is at the second
# Turn's first request. A break between two calls of one Turn (compaction, images past the budget) is
# not exercised here.
#
# ok: that Turn completed, its reply has the codeword and the gate was read, and the session file
# holds exactly one refusal, one cut (reason `refused`) and an answer after it.
# not_exercised: the first Turn left no signed reasoning (asked twice at most), or the model answered
# without refusing anything. Neither says the platform works with a model that checks, so the REAL
# line then reads 0/0 and names why; it does not fail the run, and it is not a pass.

REASK_WHY="not run"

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
# through the gate, then the session's counts in RK_*. Prints ok | fail | not_exercised.
reask_outcome() {
  if [ -z "$RK_CUTS" ]; then echo fail; return 0; fi
  if [ "$RK_CUTS" -eq 0 ] && [ "$RK_REFUSED" -eq 0 ] && [ "$1" = completed ]; then
    echo not_exercised; return 0
  fi
  if [ "$1" = completed ] && [ "$2" -eq 1 ] && [ "$3" -ge 1 ] && [ "$RK_REFUSED" -eq 1 ] &&
    [ "$RK_CUTS" -eq 1 ] && [ "$RK_REASONS" = refused ] && [ "$RK_ANSWERED" -eq 1 ]; then
    echo ok; return 0
  fi
  echo fail
}

real_reask_step() {
  rk_code="reask-$(real_token)"
  rk_out1=$(run_driver send-and-wait "$BOB_KEY" "" "请记住这个暗号：$rk_code 。再算一道题：500 以内恰好有 6 个正因数的正整数有几个？仔细推理，最后只回复「记住了」和这道题的答案。" 240000)
  rk_chat=$(parse_kv "$rk_out1" CHAT_ID)
  rk_t1=$(parse_kv "$rk_out1" TURN_STATUS)
  if [ -z "$rk_chat" ] || [ "$rk_t1" != completed ]; then
    real_run_line reask 1 fail "turns=${rk_t1:-none},none (the first Turn did not complete)"
    real_stat_add reask 0 0 0 0 0
    return 0
  fi
  reask_session "$rk_chat"
  if [ "${RK_SIGNED:-0}" -eq 0 ]; then
    run_driver send-and-wait "$BOB_KEY" "$rk_chat" "再算一道，同样仔细推理：1000 以内恰好有 8 个正因数的正整数有几个？只回复答案。" 240000 >/dev/null
    reask_session "$rk_chat"
  fi
  if [ -n "$RK_SIGNED" ] && [ "$RK_SIGNED" -eq 0 ]; then
    REASK_WHY="the model left no signed reasoning"
    real_run_line reask 1 not_exercised "turns=$rk_t1,none signed=0"
    return 0
  fi
  rk_signed=${RK_SIGNED:-unread}

  rk_out=$(cap "$ALICE_KEY" connect_gatekeeper "{\"gatekeeperId\":\"$GATEKEEPER_ID_HTTP\",\"principalId\":\"$BOB_PRINCIPAL_ID\"}" "d.result.id")
  rk_grant=$(parse_kv "$rk_out" EXTRACTED)
  [ "$(parse_kv "$rk_out" HTTP_STATUS)" = "200" ] || fail "real-reask-connect" "connect_gatekeeper(http) for bob HTTP $(parse_kv "$rk_out" HTTP_STATUS): $(parse_kv "$rk_out" BODY)"
  rk_reads="select count(*) from audit_records where workspace_id='$WORKSPACE_ID' and action='observe_operation' and actor_principal_id='$BOB_PRINCIPAL_ID'"
  rk_before=$(psql_ws "$rk_reads")
  rk_out2=$(run_driver send-and-wait "$BOB_KEY" "$rk_chat" "我让你记住的暗号是什么？另外用刚接上的测试 API 读一次 GET 的返回，两样一起告诉我。" 240000)
  rk_t2=$(parse_kv "$rk_out2" TURN_STATUS)
  rk_recalled=0
  case "$(chat_last_assistant_text "$BOB_KEY" "$rk_chat")" in *"$rk_code"*) rk_recalled=1 ;; esac
  rk_after=$(psql_ws "$rk_reads")
  rk_read=$(( ${rk_after:-0} - ${rk_before:-0} ))
  reask_session "$rk_chat"
  rk_outcome=$(reask_outcome "${rk_t2:-none}" "$rk_recalled" "$rk_read")
  real_run_line reask 1 "$rk_outcome" "turns=$rk_t1,${rk_t2:-none} signed=$rk_signed refused=${RK_REFUSED:-unread} cuts=${RK_CUTS:-unread}[${RK_REASONS}] answered_after_cut=${RK_ANSWERED:-unread} recalled=$rk_recalled gate_reads=$rk_read"
  rk_tc=$(parse_kv "$rk_out2" TOOL_CALLS); rk_te=$(parse_kv "$rk_out2" TOOL_ERRORS)
  case "$rk_outcome" in
    ok) real_stat_add reask 1 "${rk_tc:-0}" "${rk_te:-0}" 0 0 ;;
    not_exercised) REASK_WHY="the model refused nothing" ;;
    *) real_stat_add reask 0 "${rk_tc:-0}" "${rk_te:-0}" 0 0 ;;
  esac
  # bob goes back to holding no gate, as the steps after this one expect.
  [ -z "$rk_grant" ] || cap "$ALICE_KEY" revoke_capability "{\"grantId\":\"$rk_grant\"}" "" >/dev/null
  return 0
}

# The scenario's REAL line; returns 1 when it ran and did not succeed.
real_reask_summary() {
  if [ "${REAL_N_reask:-0}" -gt 0 ]; then
    printf 'REAL scenario=reask ok=%s/%s turn_tool_calls=%s turn_tool_errors=%s worker_tool_calls=0 worker_tool_errors=0\n' "${REAL_OK_reask:-0}" "${REAL_N_reask:-0}" "${REAL_TC_reask:-0}" "${REAL_TE_reask:-0}"
    [ "${REAL_OK_reask:-0}" -gt 0 ]
    return
  fi
  echo "REAL scenario=reask ok=0/0 turn_tool_calls=0 turn_tool_errors=0 worker_tool_calls=0 worker_tool_errors=0 (not exercised: $REASK_WHY — says nothing about a model that checks its history)"
}
