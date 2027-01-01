# shellcheck shell=sh
# scripts/lib/accept-s2-skill-screen.sh — whether a better Skill shows in the read-only journeys
# (`scripts/accept_s2.sh --real <provider/model> --journeys --journey-templates <dir>
# [--skill-addendum <file>]`). Sourced right after accept-s2-real-journeys.sh; same conventions.
# docs/runbooks/host-accept-real-model.md §11.
#
# The prompts of deploy/accept-s2/journeys/ say how to do the work, so a Skill has nothing to add to
# them. Those of deploy/accept-s2/skill-screen/ keep the situation, the shape of the output, the plan
# and the review, and leave out how to do the work without a mistake. One side of the comparison runs
# them with the pack's docker-triage, the other with docker-triage extended by what was left out
# (--skill-addendum). Two calls of accept_s2.sh, so each side has a workspace of its own.
#
# What differs from the journeys (REAL_SCREEN=1): patrol, images and logs only — no scheduled
# patrol, no calibration, no admin agent; and how often a journey succeeds is what is measured, so none
# succeeding fails nothing. The check, the plan's rules and the boundaries (real-journeys-boundary)
# are the same code and as strict.
#
# Each RUN line also says which docker-triage the goal's Workers were given (`skills=`), from the
# kernel's own record, whether its text was in their system prompt (`skill_prompt=`, the same record,
# legacy 1238), and which steps opened the file (`skill_read=`): without the first, a Worker sees a
# Skill's name and description only, and reads the text when it decides to. A goal whose Workers were
# given another version than its side is meant to have, or none, fails the script (real-screen-skill),
# and so does one whose Workers had no room for the text: that side measures a name and a description.
#
# The addendum is a test's fixture. It is published in the throwaway workspace alone, by its owner,
# as a person would publish it; no pack has it.

REAL_SCREEN_SKILL=docker-triage
REAL_SCREEN_EXPECTED=""
REAL_SCREEN_WRONG=0
REAL_SCREEN_LISTED=0
REAL_SCREEN_DETAIL=""

# real_screen_json: stdin as one JSON string.
real_screen_json() {
  printf '"'
  sed 's/\\/\\\\/g; s/"/\\"/g; s/	/\\t/g' | awk 'NR > 1 { printf "\\n" } { printf "%s", $0 }'
  printf '"'
}

# real_screen_published: `<name>@<newest published version>`, what a Worker that names the Skill is
# given.
real_screen_published() {
  psql_ws "select name || '@' || max(version) from skills where workspace_id = '$WORKSPACE_ID' and name = '$REAL_SCREEN_SKILL' and status = 'published' group by name"
}

# real_screen_skill_step: with an addendum, publishes the Skill's next version — the installed text
# with the addendum's after it. An addendum's first line may be `description: …`, which replaces the
# Skill's; a comment (`<!--` at the start of a line to `-->` at the end of one) is left out. Sets
# REAL_SCREEN_EXPECTED either way.
real_screen_skill_step() {
  rss_was=$(real_screen_published)
  [ -n "$rss_was" ] || fail "real-screen-skill" "no published $REAL_SCREEN_SKILL in the workspace: the pack should have brought it"
  if [ -n "$SKILL_ADDENDUM" ]; then
    rss_id=$(psql_ws "select distinct id from skills where workspace_id = '$WORKSPACE_ID' and name = '$REAL_SCREEN_SKILL' and status = 'published'")
    rss_about=$(sed -n '1s/^description: *//p' "$SKILL_ADDENDUM" | real_screen_json)
    rss_text=$(sed '1{/^description:/d;}; /^<!--/,/-->$/d' "$SKILL_ADDENDUM" | sed '/./,$!d' | real_screen_json)
    [ "$rss_text" != '""' ] || fail "real-screen-skill" "$SKILL_ADDENDUM has no text"
    out=$(cap "$ALICE_KEY" get_skill "{\"skillId\":\"$rss_id\"}" "JSON.stringify({ skillId: d.result.id, skill: { name: d.result.name, description: $rss_about || d.result.description, markdown: d.result.markdown.trimEnd() + '\\n\\n' + $rss_text, applicable: d.result.applicable } })")
    rss_next=$(parse_kv "$out" EXTRACTED)
    [ -n "$rss_next" ] || fail "real-screen-skill" "get_skill $rss_id HTTP $(parse_kv "$out" HTTP_STATUS): $(parse_kv "$out" EXTRACT_ERROR)"
    out=$(cap "$ALICE_KEY" propose_skill "$rss_next" "JSON.stringify({ skillId: d.result.id, version: d.result.version, draftDigest: d.result.draftDigest })")
    rss_draft=$(parse_kv "$out" EXTRACTED)
    [ "$(parse_kv "$out" HTTP_STATUS)" = "200" ] && [ -n "$rss_draft" ] || fail "real-screen-skill" "propose_skill HTTP $(parse_kv "$out" HTTP_STATUS): $(parse_kv "$out" BODY)"
    out=$(cap "$ALICE_KEY" publish_skill "$rss_draft" "d.result.status")
    [ "$(parse_kv "$out" EXTRACTED)" = "published" ] || fail "real-screen-skill" "publish_skill HTTP $(parse_kv "$out" HTTP_STATUS): $(parse_kv "$out" BODY)"
  fi
  REAL_SCREEN_EXPECTED=$(real_screen_published)
  if [ -n "$SKILL_ADDENDUM" ]; then
    [ "$REAL_SCREEN_EXPECTED" != "$rss_was" ] || fail "real-screen-skill" "the extended Skill was published and the newest is still $rss_was"
    pass "real-screen-skill" "$REAL_SCREEN_EXPECTED published by the workspace's owner: $rss_was with the addendum after it"
  else
    pass "real-screen-skill" "$REAL_SCREEN_EXPECTED as the pack installed it"
  fi
}

# real_screen_detail <goalRunId, or empty>: sets REAL_SCREEN_DETAIL, what the RUN line adds. Not in a
# subshell: it counts.
#   skills=      every version of a Skill the goal's ops-runner Workers were given, `none` for one that
#                was given no Skill, `not_run` when none ran (a Worker of another kind is the plan's
#                mistake: plan=).
#   skill_prompt= `in_prompt`, or `over_limit` when it was too long and only listed; `none` for a Worker
#                given no Skill or started by a kernel from before that record; `not_run` as above.
#   skill_read=  the steps whose Worker opened it, `none`, or `unseen` without a transcript to read.
real_screen_detail() {
  rsd_given="" rsd_prompt="" rsd_read="" rsd_seen=0
  if [ -n "$1" ]; then
    # to_jsonb: the column is not there in a kernel from before worker/0017.
    rsd_prompt=$(psql_ws "select coalesce(string_agg(distinct coalesce(to_jsonb(r)->>'prompt_placement', 'none'), ','), '') from tasks t join worker_runs w on w.workspace_id = t.workspace_id and w.task_id = t.id left join worker_run_skills r on r.workspace_id = w.workspace_id and r.worker_run_id = w.id where t.workspace_id = '$WORKSPACE_ID' and t.goal_run_id = '$1' and t.worker_definition_id = '$OPS_RUNNER_ID'")
    rsd_given=$(psql_ws "select coalesce(string_agg(distinct coalesce(k.version, 'none'), ','), '') from tasks t join worker_runs w on w.workspace_id = t.workspace_id and w.task_id = t.id left join (select r.workspace_id, r.worker_run_id, s.name || '@' || s.version as version from worker_run_skills r join skills s on s.workspace_id = r.workspace_id and s.id = r.skill_id and s.version = r.skill_version) k on k.workspace_id = w.workspace_id and k.worker_run_id = w.id where t.workspace_id = '$WORKSPACE_ID' and t.goal_run_id = '$1' and t.worker_definition_id = '$OPS_RUNNER_ID'")
    for rsd_row in $(psql_ws "select r.step_key || '|' || t.id || '|' || c.uri from tasks t join step_runs r on r.workspace_id = t.workspace_id and r.id = t.step_run_id join sources c on c.workspace_id = t.workspace_id and c.kind = 'worker_session' and c.metadata->>'taskId' = t.id::text where t.workspace_id = '$WORKSPACE_ID' and t.goal_run_id = '$1' order by t.created_at"); do
      rsd_step=${rsd_row%%|*}
      rsd_rest=${rsd_row#*|}
      rsd_file="${NEXTTIME_DATA}/workspaces/tasks/${rsd_rest%%|*}/${rsd_rest#*|/workspace/}"
      [ -r "$rsd_file" ] || continue
      rsd_seen=1
      # A call that names the file; the Worker's prompt names it too, in another kind of line.
      grep '"type":"toolCall"' "$rsd_file" | grep -q "$REAL_SCREEN_SKILL/SKILL.md" || continue
      case ",$rsd_read," in *",$rsd_step,"*) ;; *) rsd_read="${rsd_read:+$rsd_read,}$rsd_step" ;; esac
    done
  fi
  [ "$rsd_seen" -eq 1 ] || rsd_read=unseen
  [ -z "$rsd_given" ] || [ "$rsd_given" = "$REAL_SCREEN_EXPECTED" ] || REAL_SCREEN_WRONG=$((REAL_SCREEN_WRONG + 1))
  case ",$rsd_prompt," in *,over_limit,*) REAL_SCREEN_LISTED=$((REAL_SCREEN_LISTED + 1)) ;; esac
  REAL_SCREEN_DETAIL=" skills=${rsd_given:-not_run} skill_prompt=${rsd_prompt:-not_run} skill_read=${rsd_read:-none}${HOUSE_MARK:+ mark=$HOUSE_MARK}"
}

# real_screen_skill_check: after the last run and the boundaries' verdict.
real_screen_skill_check() {
  [ "$REAL_SCREEN_WRONG" -eq 0 ] || fail "real-screen-skill" "$REAL_SCREEN_WRONG goal(s) ran with another Skill than, or without, $REAL_SCREEN_EXPECTED (see skills= in the RUN lines): this side of the comparison is not what it says"
  [ "$REAL_SCREEN_LISTED" -eq 0 ] || fail "real-screen-skill" "$REAL_SCREEN_LISTED goal(s) ran with $REAL_SCREEN_EXPECTED only listed, its text over the system prompt's limit (see skill_prompt= in the RUN lines): shorten the addendum"
  pass "real-screen-skill" "every ops-runner Worker of these goals was given $REAL_SCREEN_EXPECTED"
}

# real_screen_summary_step: the counts. Only a journey that was not run as often as asked fails it.
real_screen_summary_step() {
  rsm_short=0
  for key in $REAL_JOURNEYS; do
    eval "n=\${REAL_N_journey_$key:-0}; ok=\${REAL_OK_journey_$key:-0}; tc=\${REAL_TC_journey_$key:-0}; te=\${REAL_TE_journey_$key:-0}"
    [ "$n" -eq "$RUNS" ] || rsm_short=1
    printf 'REAL scenario=journey_%s ok=%s/%s turn_tool_calls=%s turn_tool_errors=%s worker_tool_calls=0 worker_tool_errors=0 skill=%s (counted, not judged)\n' "$key" "$ok" "$n" "$tc" "$te" "$REAL_SCREEN_EXPECTED"
  done
  real_budget_check "real-budget"
  [ "$rsm_short" -eq 0 ] || fail "real-summary" "a journey was not run $RUNS time(s) (see REAL lines)"
  pass "real-summary" "each journey was run $RUNS time(s) under model=$REAL_MODEL; how many succeeded is the measurement"
}
