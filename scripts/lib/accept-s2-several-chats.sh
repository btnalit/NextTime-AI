# scripts/lib/accept-s2-several-chats.sh — legacy 1180: one person sends in three Chats at once,
# with the entry agent and again with the admin agent, on the real runtime. Run by
# scripts/accept_s2.sh in its fake-provider path (`several_chats_step`, and `admin_several_chats_step`
# after the admin agent's scenarios). Sourced by accept_s2.sh after accept-s2-goals.sh, whose held
# turns it uses (fake_llm_wait_hold, fake_llm_release), and accept-s2-admin-agent.sh (ADMIN_*,
# admin_cred); POSIX sh, same conventions (pass/fail, parse_kv, run_driver, psql_ws, no jq).
#
# What it proves, on the stack as deployed (real pi in the person's own resident container, one
# process for all of their Chats with that agent):
#   - a message sent in a second and a third Chat while the agent answers the first one's is not
#     refused: both Turns wait (`queued` in the database, and the send's own answer says so to the
#     sender), and each begins by itself once the one before it ends;
#   - all three Turns complete, each Chat holding the answer to its own question and none of the
#     others';
#   - the agent answered them one at a time: no two of the three Turns' run intervals
#     (`started_at` to `ended_at`) overlap, and the first one sent ran first;
#   - what the entry agent reports about each Turn (`report_turn`) stays with that Turn, although
#     the next one begins at once. The admin agent reports none.
#
# The overlap is not left to chance: fake-llm holds the first Turn's answer (accept-s2-goals.sh
# "Held turns") until both others are in the queue. Two people at once — two processes, nothing
# waits — is the `concurrent` scenario of --real --extended; the same person at once with a real
# model is its `same_person`.
#
# Nothing to clean up of its own: a held turn answers by itself after 120 s, and cleanup_step
# releases the name before that (GOAL_HOLDS) and reclaims the containers.

# several_chats_run <check prefix> <credential> <chat argument> <workspaceId> <principalId> <agent>:
# the scenario for one agent — <agent> is `entry` or `admin_agent`, <chat argument> what send-and-wait
# takes to open a new Chat with it.
several_chats_run() {
  case "$6" in admin_agent) sc_agent="admin agent" ;; *) sc_agent="entry agent" ;; esac
  sc_nonce=$(real_token)
  sc_hold="several-$sc_nonce"
  sc_turns="workspace_id='$4' and started_by='$5' and kind='agent_turn' and (coalesce(metadata->>'sessionKind', '') = 'admin_agent') = ('$6' = 'admin_agent')"
  sc_deadline=$(($(date +%s) + 60))
  while :; do
    sc_open=$(psql_ws "select count(*) from activities where $sc_turns and status in ('running','queued')")
    [ "$sc_open" != "0" ] || break
    [ "$(date +%s)" -lt "$sc_deadline" ] || fail "$1-queued" "the $sc_agent of $5 still has '$sc_open' unfinished Turn(s) of an earlier step after 60s, expected none"
    sleep 2
  done
  sc_tmp=$(mktemp -d)

  GOAL_HOLDS="$GOAL_HOLDS $sc_hold"
  run_driver send-and-wait "$2" "$3" "几个对话同时发 CHAT_MARK=$sc_nonce-1 HOLD=$sc_hold" 240000 >"$sc_tmp/1" 2>&1 &
  sc_pid1=$!
  fake_llm_wait_hold "$sc_hold" 120 || fail "$1-queued" "the first Chat's model call never reached fake-llm within 120s: $(tail -3 "$sc_tmp/1")"
  run_driver send-and-wait "$2" "$3" "几个对话同时发 CHAT_MARK=$sc_nonce-2" 240000 >"$sc_tmp/2" 2>&1 &
  sc_pid2=$!
  run_driver send-and-wait "$2" "$3" "几个对话同时发 CHAT_MARK=$sc_nonce-3" 240000 >"$sc_tmp/3" 2>&1 &
  sc_pid3=$!

  # Both wait while the first is held. fake-llm answers a held turn by itself after 120 s, so this
  # ends well before that.
  sc_deadline=$(($(date +%s) + 60))
  while :; do
    sc_states=$(psql_ws "select string_agg(status, ',' order by status) from activities where $sc_turns and status in ('running','queued')")
    [ "$sc_states" != "queued,queued,running" ] || break
    [ "$(date +%s)" -lt "$sc_deadline" ] || {
      fake_llm_release "$sc_hold" >/dev/null
      fail "$1-queued" "with the first Chat's Turn held, the $sc_agent's unfinished Turns read '${sc_states:-none}', expected queued,queued,running (2nd: $(tail -3 "$sc_tmp/2" | tr '\n' ' '); 3rd: $(tail -3 "$sc_tmp/3" | tr '\n' ' '))"
    }
    sleep 1
  done
  sc_released=$(fake_llm_release "$sc_hold")
  wait "$sc_pid1"
  wait "$sc_pid2"
  wait "$sc_pid3"
  sc_out1=$(cat "$sc_tmp/1") sc_out2=$(cat "$sc_tmp/2") sc_out3=$(cat "$sc_tmp/3")
  rm -rf "$sc_tmp"
  [ "$sc_released" = "1" ] || fail "$1-queued" "releasing the first Chat's held turn answered '$sc_released' request(s), expected 1: it was not waiting for its answer all along"
  sc_queued="$(parse_kv "$sc_out1" TURN_QUEUED),$(parse_kv "$sc_out2" TURN_QUEUED),$(parse_kv "$sc_out3" TURN_QUEUED)"
  [ "$sc_queued" = "0,1,1" ] || fail "$1-queued" "the three senders were told queued=$sc_queued, expected 0,1,1"
  pass "$1-queued" "three Chats of one person with the $sc_agent: the first answering, the second and third waiting, and their senders told so"

  # Each Chat: its Turn completed, with the answer to its own question and to no other.
  sc_chats="" sc_ids="" sc_expected=""
  for sc_n in 1 2 3; do
    eval "sc_out=\$sc_out$sc_n"
    sc_chat=$(parse_kv "$sc_out" CHAT_ID)
    sc_turn=$(parse_kv "$sc_out" TURN_ID)
    sc_status=$(parse_kv "$sc_out" TURN_STATUS)
    [ "$sc_status" = "completed" ] || fail "$1-replies" "Chat $sc_n of 3 (${sc_chat:-none}): its Turn ${sc_turn:-none} ended '${sc_status:-not settled within 240s}', not completed"
    case " $sc_chats " in *" $sc_chat "*) fail "$1-replies" "Chat $sc_n of 3 is $sc_chat, one the script already sent in: expected three Chats" ;; esac
    sc_chats="$sc_chats $sc_chat"
    sc_ids="$sc_ids${sc_ids:+,}'$sc_turn'::uuid"
    sc_expected="$sc_expected${sc_expected:+,}SEVERAL_CHATS_ANSWER=$sc_nonce-$sc_n"
    sc_text=$(chat_assistant_text "$2" "$sc_chat")
    # The whole of what the assistant said there, lower-cased: one answer, to this Chat's question.
    [ "$sc_text" = "several_chats_answer=$sc_nonce-$sc_n" ] || fail "$1-replies" "Chat $sc_n of 3 ($sc_chat) holds '$sc_text', expected only the answer to its own question (several_chats_answer=$sc_nonce-$sc_n)"
  done
  pass "$1-replies" "each of the three Chats has its own answer and none of the others'"

  # One at a time, the first one sent first; the two that waited began when the one before had ended.
  sc_order=$(psql_ws "with t as (select id, status, started_at, ended_at, lag(ended_at) over (order by started_at) as before_ended, row_number() over (order by started_at) as n from activities where workspace_id='$4' and id in ($sc_ids)) select count(*) || ',' || count(*) filter (where started_at < before_ended) || ',' || (min(id::text) filter (where n = 1)) from t where status = 'completed'")
  sc_first=$(parse_kv "$sc_out1" TURN_ID)
  [ "$sc_order" = "3,0,$sc_first" ] || fail "$1-one-at-a-time" "the three Turns read '$sc_order' (completed, begun before the one before had ended, first to run), expected 3,0,$sc_first"
  pass "$1-one-at-a-time" "the three Turns ran one after the other, the first one sent first"

  [ "$6" = "entry" ] || return 0
  # report_turn arrives around the Turn's end, when the next Turn is already beginning.
  sc_tries=0
  while :; do
    sc_summaries=$(psql_ws "select string_agg(coalesce(metadata->>'summary', '(none)'), ',' order by array_position(array[$sc_ids], id)) from activities where workspace_id='$4' and id in ($sc_ids)")
    [ "$sc_summaries" != "$sc_expected" ] || break
    sc_tries=$((sc_tries + 1))
    [ "$sc_tries" -lt 10 ] || fail "$1-reports" "the three Turns' summaries read '$sc_summaries', expected each one's own answer: '$sc_expected'"
    sleep 1
  done
  pass "$1-reports" "each Turn carries the entry agent's report of that Turn"
}

# alice, with her entry agent, in this run's workspace.
several_chats_step() {
  several_chats_run several-chats "$ALICE_KEY" "" "$WORKSPACE_ID" "$ALICE_PRINCIPAL_ID" entry
}

# The run's administrator, with the admin agent, in the trial workspace admin_agent_setup made.
# Nothing when the kernel has the switch off (admin_agent_setup's NOTE line said so).
admin_several_chats_step() {
  [ -n "$ADMIN_TRIAL_ID" ] || return 0
  several_chats_run admin-several-chats "$(admin_cred "$ADMIN_TRIAL_ID")" new:admin_agent "$ADMIN_TRIAL_ID" "$ADMIN_PRINCIPAL_ID" admin_agent
}
