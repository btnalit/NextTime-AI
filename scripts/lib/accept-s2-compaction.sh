# scripts/lib/accept-s2-compaction.sh — legacy 1193 / 1207: a conversation reaches the provider's
# compaction line in the middle of a Turn. Run by scripts/accept_s2.sh, fake path and --real alike
# (`compaction_step`), only with ACCEPT_COMPACTION=1 (scripts/staging-rehearsal.sh sets it); cleaned
# up by its cleanup_step (`compaction_cleanup`). Sourced after accept-s2-admin-agent.sh, whose
# administrator it may share; POSIX sh, same conventions (pass/fail, cap, parse_kv, run_driver, no
# temp file, no jq).
#
# What it proves on the stack as deployed, which the extension's own tests (compaction-line.sdk.test.ts,
# the real pi in one process) cannot: a line an administrator sets reaches the entry container's pi
# through llm-proxy, models.json and the container's start, and the Turn it interrupts goes on.
#   - the run's platform administrator sets the provider's compaction line to 40,000 tokens, the least
#     it takes (PUT /api/llm-admin/providers/<id>, the whole row as read, as the console does);
#   - bob's entry container is stopped, so that the next Turn starts one that reads the new line;
#   - bob asks his agent to read three files, one after another, of about 48,000 characters each, and
#     to answer with the word on the first line of each. One to three of them pass the line. The first
#     line, because a summary is written from the first 2,000 characters of a tool's result (pi's
#     serializeConversation): what a long file says at its end does not get into it;
#   - the container's log then has `check=compaction result=ok reason=threshold`, each at 40,000 tokens
#     or more, and none that failed; the session file has a compaction with an answer of the model after
#     it; the Turn completed; the reply has all three words, so what was read before the compaction
#     went through its summary;
#   - bob asks for the words once more in the same Chat, without reading: answered too.
# Then the line is put back and bob's container is stopped again.
#
# With --real each model call of the two Turns is listed as `read|written` of the cache (RUN
# scenario=compaction `cache=`): one call after the compaction writes its new beginning, the ones after
# it should read that back. Reported, never judged: a provider may drop a cache, or not count one.
#
# Never by default on a host: with --real the line is the real provider's, so for those minutes it is
# every conversation's whose container starts meanwhile. The fake path has a provider store of its own.

COMPACTION_LINE=40000
# The provider whose line this run changed, empty when none is changed.
COMPACTION_PROVIDER=""
# What its line was before: a number, null for the platform's default, or `file` for a provider that
# llm-providers.yaml has and the console never stored.
COMPACTION_WAS=""
COMPACTION_FILES=""
COMPACTION_OUTCOME=not_run

# The model bob's entry agent runs on.
compaction_model() {
  if [ "$REAL" -eq 1 ]; then printf '%s' "$REAL_MODEL"; else printf 'fake/fake-echo'; fi
}

# Sets provider $1's line to $2 (a number, null or file); COMPACTION_ERROR says why when it did not.
compaction_set_line() {
  cl_out=$(run_driver provider-line "$(admin_cred)" "$1" "$2")
  COMPACTION_ERROR=""
  if [ "$(parse_kv "$cl_out" HTTP_STATUS)" != 200 ] || [ "$(parse_kv "$cl_out" LINE)" != "$2" ]; then
    COMPACTION_ERROR="provider-line: HTTP $(parse_kv "$cl_out" HTTP_STATUS) line='$(parse_kv "$cl_out" LINE)' $(parse_kv "$cl_out" ERROR)"
    return 1
  fi
}

# The three files, in bob's own directory (/workspace of his container); the first line of each is
# FILE_WORD_<n>=<a random word>. Sets COMPACTION_WORDS.
compaction_files() {
  cf_dir="${NEXTTIME_DATA}/workspaces/${BOB_PRINCIPAL_ID}"
  # Made when his first container starts, which earlier steps did unless they were left out.
  [ -d "$cf_dir" ] || run_driver send-and-wait "$BOB_KEY" "" "你好" 120000 >/dev/null
  [ -d "$cf_dir" ] || return 1
  COMPACTION_WORDS=""
  for cf_n in 1 2 3; do
    cf_word=$(real_token)
    COMPACTION_WORDS="$COMPACTION_WORDS $cf_word"
    COMPACTION_FILES="$COMPACTION_FILES $cf_dir/compaction-$cf_n.txt"
    {
      printf 'FILE_WORD_%s=%s\n' "$cf_n" "$cf_word"
      awk -v n="$cf_n" 'BEGIN { for (i = 1; i <= 640; i++) printf "file %d entry %04d: nothing of note happened, the usual checks were all in order.\n", n, i }'
    } >"$cf_dir/compaction-$cf_n.txt" || return 1
    chmod 644 "$cf_dir/compaction-$cf_n.txt" || return 1
  done
}

# Whether text $1 has every word of COMPACTION_WORDS.
compaction_words_in() {
  for cw in $COMPACTION_WORDS; do
    case "$1" in *"$cw"*) : ;; *) return 1 ;; esac
  done
}

# bob's compactions so far, from his container's log: `<result> <tokens_before>` per line.
compaction_log() {
  docker logs "nexttime-entry-$BOB_PRINCIPAL_ID" </dev/null 2>&1 |
    sed -n 's/.*check=compaction result=\([a-z]*\) reason=\([a-z_]*\)\( tokens_before=\([0-9]*\)\)*.*/\1 \2 \4/p'
}

# `read|written` of the cache of each of bob's entry calls since $1, in order.
compaction_cache() {
  psql_ws "select coalesce(string_agg(coalesce(u.cache_read_tokens,0) || '|' || coalesce(u.cache_write_tokens,0), ',' order by u.started_at), 'none') from llm_usage u join sessions s on s.workspace_id=u.workspace_id and s.id=u.session_id where u.workspace_id='$WORKSPACE_ID' and s.principal_id='$BOB_PRINCIPAL_ID' and s.kind='entry' and u.started_at >= '$1'"
}

compaction_step() {
  if [ "${ACCEPT_COMPACTION:-0}" != 1 ]; then
    echo "NOTE compaction the compaction scenario not run: it lowers the provider's compaction line for some minutes — set ACCEPT_COMPACTION=1 where nobody else uses the stack (docs/runbooks/host-accept-s2.md)"
    return 0
  fi
  platform_admin_login compaction-administrator
  cs_model=$(compaction_model)
  cs_provider=${cs_model%%/*}
  if [ "$REAL" -eq 0 ]; then
    # The fake path's provider store, models.json and model limits, which no other step writes:
    # accept_provider_up leaves both directories to this script's user, llm-proxy runs as 10001.
    chown 10001 "$NEXTTIME_DATA/accept" "$NEXTTIME_DATA/accept/models" "$NEXTTIME_DATA/accept/models/models.json" ||
      fail "compaction-line" "could not give llm-proxy (uid 10001) the fake provider's store under ${NEXTTIME_DATA}/accept"
  fi
  # Read and marked before the call: a line that was set but not reported is put back all the same.
  cs_out=$(run_driver provider-line "$(admin_cred)" "$cs_provider" show)
  COMPACTION_WAS=$(parse_kv "$cs_out" LINE)
  [ -n "$COMPACTION_WAS" ] || fail "compaction-line" "could not read the provider's line: $(parse_kv "$cs_out" ERROR)"
  COMPACTION_PROVIDER=$cs_provider
  # The provider's name is not in the message: with --real it is not for the log.
  compaction_set_line "$cs_provider" "$COMPACTION_LINE" || fail "compaction-line" "$COMPACTION_ERROR"
  pass "compaction-line" "the provider's conversations are compacted at $COMPACTION_LINE tokens (was: $COMPACTION_WAS)"

  compaction_files || fail "compaction-files" "could not write three files into bob's own directory"
  resident_stop "$BOB_PRINCIPAL_ID" >/dev/null
  cs_from=$(psql_ws "select clock_timestamp()")
  cs_out=$(run_driver send-and-wait "$BOB_KEY" "" "请依次读完 compaction-1.txt、compaction-2.txt、compaction-3.txt 这三个文件：一次只读一个，整个读完，再读下一个。每个文件的第一行写着一个词（FILE_WORD_几= 后面的部分），全部读完后把三个词按顺序告诉我。" 420000)
  cs_chat=$(parse_kv "$cs_out" CHAT_ID)
  cs_t1=$(parse_kv "$cs_out" TURN_STATUS)
  cs_words1=0
  [ -z "$cs_chat" ] || ! compaction_words_in "$(chat_last_assistant_text "$BOB_KEY" "$cs_chat")" || cs_words1=1
  # Read before the second Turn: a compaction of the first one, or none.
  cs_log=$(compaction_log)
  cs_file="${NEXTTIME_DATA}/workspaces/${BOB_PRINCIPAL_ID}/.pi/sessions/chat-$cs_chat.jsonl"
  cs_entries="" cs_inside=""
  if [ -n "$cs_chat" ] && [ -f "$cs_file" ]; then
    cs_out=$(run_driver_mount "$cs_file" session-cuts /tmp/mounted)
    cs_entries=$(parse_kv "$cs_out" COMPACTIONS)
    cs_inside=$(parse_kv "$cs_out" ANSWERED_AFTER_COMPACTION)
  fi
  cs_t2="" cs_words2=0
  if [ "$cs_t1" = completed ]; then
    cs_out=$(run_driver send-and-wait "$BOB_KEY" "$cs_chat" "刚才依次读完的三个文件，第一行的三个词是什么？不要再读文件，直接回答。" 240000)
    cs_t2=$(parse_kv "$cs_out" TURN_STATUS)
    ! compaction_words_in "$(chat_last_assistant_text "$BOB_KEY" "$cs_chat")" || cs_words2=1
  fi
  cs_ok=$(printf '%s\n' "$cs_log" | awk -v line="$COMPACTION_LINE" '$1 == "ok" && $2 == "threshold" && $3 >= line { n++ } END { print n + 0 }')
  cs_other=$(printf '%s\n' "$cs_log" | awk -v line="$COMPACTION_LINE" 'NF && !($1 == "ok" && $2 == "threshold" && $3 >= line) { printf "%s%s", s, $0; s = "; " }')
  cs_before=$(printf '%s\n' "$cs_log" | awk '$3 { printf "%s%s", s, $3; s = "," }')
  cs_seen="turns=${cs_t1:-none},${cs_t2:-none} compactions=$cs_ok[${cs_before:-none}]${cs_other:+ unexpected=[$cs_other]} session=${cs_entries:-unread} answered_after=${cs_inside:-unread} words=$cs_words1,$cs_words2"

  # The platform's part: with a real model too, a line that did nothing or a Turn that did not go on
  # after it is a defect. The words are the model's (and its summary's) to keep.
  cs_platform=0
  [ "$cs_t1" = completed ] && [ "$cs_t2" = completed ] && [ "$cs_ok" -ge 1 ] && [ -z "$cs_other" ] &&
    [ "${cs_entries:-0}" -ge 1 ] && [ "${cs_inside:-0}" -eq 1 ] && cs_platform=1
  if [ "$REAL" -eq 1 ]; then
    # llm-proxy reports usage in batches: the same answer twice.
    cs_n=0 cs_cache="" cs_now=$(compaction_cache "$cs_from")
    while [ "$cs_now" != "$cs_cache" ] && [ "$cs_n" -lt 10 ]; do
      cs_n=$((cs_n + 1)) cs_cache=$cs_now
      sleep 4
      cs_now=$(compaction_cache "$cs_from")
    done
    # A model that read less than it was asked to never came to the line.
    cs_outcome=fail
    [ "$cs_t1,$cs_t2,$cs_log,${cs_entries:-unread}" != "completed,completed,,0" ] || cs_outcome=not_exercised
    [ "$cs_platform" -eq 0 ] || cs_outcome=model_miss
    [ "$cs_outcome" != model_miss ] || [ "$cs_words1$cs_words2" != 11 ] || cs_outcome=ok
    COMPACTION_OUTCOME=$cs_outcome
    real_run_line compaction 1 "$cs_outcome" "$cs_seen cache=$cs_now"
  else
    [ "$cs_platform" -eq 1 ] && [ "$cs_words1$cs_words2" = 11 ] || fail "compaction-turn" "$cs_seen"
    pass "compaction-turn" "a Turn that passed the line was compacted and went on to its answer: $cs_seen"
  fi

  compaction_set_line "$COMPACTION_PROVIDER" "$COMPACTION_WAS" || fail "compaction-line-back" "$COMPACTION_ERROR"
  COMPACTION_PROVIDER=""
  compaction_cleanup
  pass "compaction-line-back" "the provider's compaction line is as it was ($COMPACTION_WAS)"
}

# The REAL line; returns 1 when the platform's part failed. model_miss: the Turn went on after its
# compaction, and a word was lost on the way (by the summary or the answer).
compaction_summary() {
  cs_n=1 cs_k=0
  case "$COMPACTION_OUTCOME" in ok) cs_k=1 ;; not_run | not_exercised) cs_n=0 ;; esac
  echo "REAL scenario=compaction ok=$cs_k/$cs_n turn_tool_calls=0 turn_tool_errors=0 worker_tool_calls=0 worker_tool_errors=0 ($COMPACTION_OUTCOME: only fail counts for the zero rule)"
  [ "$COMPACTION_OUTCOME" != fail ]
}

# Puts the line back when the scenario stopped before it did, takes its files away and stops the
# container that was started on the low line. Logged, never failed.
compaction_cleanup() {
  if [ -n "$COMPACTION_PROVIDER" ]; then
    compaction_set_line "$COMPACTION_PROVIDER" "$COMPACTION_WAS" ||
      echo "cleanup: the provider's compaction line may still be $COMPACTION_LINE, it was $COMPACTION_WAS ($COMPACTION_ERROR): set it back on the console's models page" >&2
    COMPACTION_PROVIDER=""
  fi
  [ -n "$COMPACTION_FILES" ] || return 0
  # shellcheck disable=SC2086
  rm -f $COMPACTION_FILES
  COMPACTION_FILES=""
  resident_stop "$BOB_PRINCIPAL_ID" >/dev/null 2>&1
}
