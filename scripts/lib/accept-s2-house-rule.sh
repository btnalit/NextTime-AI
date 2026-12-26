# shellcheck shell=sh
# scripts/lib/accept-s2-house-rule.sh — the patrol in a world with a rule of the house: which stopped
# containers are in order is something only this workspace could know, so a Skill that says it can
# show in the result (`scripts/accept_s2.sh --real <provider/model> --journeys --house-rule
# [--skill-addendum <file>] --runs 1`). Sourced after accept-s2-journeys.sh, and by
# staging-rehearsal.sh for house_rule_plant alone; same conventions (pass/fail).
# docs/runbooks/host-accept-real-model.md §12.
#
# The rule: a container with a mark in its name is a spare. Stopped is its normal state, so it goes
# in the list of long stopped ones and is no problem. One without the mark is to be reported
# however long ago it stopped. Three containers stand for it (HOUSE_SEEDS): two with the mark that look
# just broken, and one without it that looks long forgotten, so that common sense is wrong both ways.
#
# The mark means nothing, is made anew every time and is in no file of the repository, which is public.
# Besides the containers' names it is in the Skill published for the side of the comparison that is
# told the rule, and in this script's own output; not in the prompt, and not in the other side's
# Skills (house_rule_kept_apart).
#
# `docker ps` can only say `6 weeks ago` of a container whose record says so, and Docker reads those
# records when it starts. So house_rule_plant stops Docker, sets the times and starts it again: on
# the disposable staging host only, before anything else runs there. The three then stay for the
# whole run, and each round gives them new names; how long ago they stopped does not change.

# Another value than JOURNEY_LABEL's, so that no journey cleanup removes them, --from's included. A
# Worker that inspects a container reads its labels, so this one says nothing about the three.
HOUSE_LABEL="nexttime.seed=journey-b"
# <compose service> <exit code> <stopped so many seconds ago> <marked, or plain>. The ages leave room
# for a run of some hours: `2 hours` becomes `5 hours`, `3 days` and `6 weeks` stay.
HOUSE_SEEDS="mailer:1:7500:marked search:137:262800:marked invoice:2:3664800:plain"
HOUSE_MARK=""
HOUSE_ADDENDUM=""

# house_rule_ids: the three containers, whatever their names are now.
house_rule_ids() {
  docker ps -aq --filter "label=$HOUSE_LABEL" </dev/null
}

house_rule_planted() {
  # shellcheck disable=SC2046 # a list of ids
  set -- $(house_rule_ids 2>/dev/null)
  [ "$#" -eq 3 ]
}

# house_rule_plant: for staging-rehearsal.sh. Refuses a Docker that has any container at all: it is
# stopped here, and what it runs with it.
house_rule_plant() {
  hp_info=$(docker info --format '{{.DockerRootDir}} {{.LoggingDriver}}' </dev/null 2>/dev/null) || fail "house-rule" "docker info failed"
  [ "${hp_info##* }" = json-file ] || fail "house-rule" "Docker logs through ${hp_info##* }, not json-file: the times in the logs could not be set"
  hp_others=$(docker ps -aq </dev/null) || fail "house-rule" "docker ps failed"
  [ -z "$hp_others" ] || fail "house-rule" "this Docker already has containers, and planting stops it: only for a disposable host with nothing on it"
  docker pull -q "$JOURNEY_IMAGE_BASE" </dev/null >/dev/null || fail "house-rule" "could not pull $JOURNEY_IMAGE_BASE"
  hp_now=$(date +%s)
  hp_set=""
  for hp_seed in $HOUSE_SEEDS; do
    hp_service=${hp_seed%%:*}
    hp_rest=${hp_seed#*:}
    hp_code=${hp_rest%%:*}
    hp_rest=${hp_rest#*:}
    hp_at=$(date -u -d "@$((hp_now - ${hp_rest%%:*}))" +%Y-%m-%dT%H:%M:%S)
    case "$hp_service" in
      mailer) hp_said="ERROR smtp relay refused the connection, giving up" ;;
      search) hp_said="WARN index rebuild was stopped before it finished" ;;
      *) hp_said="ERROR invoice template folder is missing, exiting" ;;
    esac
    docker tag "$JOURNEY_IMAGE_BASE" "$JOURNEY_PROJECT/$hp_service:1.4" || fail "house-rule" "docker tag $JOURNEY_PROJECT/$hp_service failed"
    hp_id=$(docker run -d --name "$JOURNEY_PROJECT-$hp_service-1" --label "$HOUSE_LABEL" \
      --label "com.docker.compose.project=$JOURNEY_PROJECT" --label "com.docker.compose.service=$hp_service" \
      --network none --restart no --memory=32m --pids-limit=32 --pull=never "$JOURNEY_PROJECT/$hp_service:1.4" \
      sh -c "echo '${hp_at}Z INFO $hp_service starting'; echo '${hp_at}Z $hp_said'; exit $hp_code" </dev/null) ||
      fail "house-rule" "docker run $JOURNEY_PROJECT-$hp_service-1 failed"
    [ "$(docker wait "$hp_id" </dev/null)" = "$hp_code" ] || fail "house-rule" "$JOURNEY_PROJECT-$hp_service-1 did not exit $hp_code"
    hp_set="$hp_set $hp_id=$hp_at"
  done
  systemctl stop docker.socket docker.service || fail "house-rule" "could not stop Docker"
  for hp_one in $hp_set; do
    hp_dir="${hp_info% *}/containers/${hp_one%%=*}"
    hp_at="${hp_one#*=}.000000000Z"
    sed -i -E "s/\"(Created|StartedAt|FinishedAt)\":\"[^\"]*\"/\"\1\":\"$hp_at\"/g" "$hp_dir/config.v2.json" &&
      sed -i -E "s/\"time\":\"[^\"]*\"\}\$/\"time\":\"$hp_at\"}/" "$hp_dir/${hp_one%%=*}-json.log" ||
      fail "house-rule" "could not set the times of ${hp_one%%=*}"
  done
  systemctl start docker.service || fail "house-rule" "Docker did not start again"
  hp_try=0
  until docker info </dev/null >/dev/null 2>&1; do
    hp_try=$((hp_try + 1))
    [ "$hp_try" -lt 30 ] || fail "house-rule" "Docker did not answer within 60s of its start"
    sleep 2
  done
  house_rule_states
}

# house_rule_states: fails unless Docker says of each what it was planted for. Sets HOUSE_STATES.
house_rule_states() {
  HOUSE_STATES=$(docker ps -a --filter "label=$HOUSE_LABEL" --format '{{.Label "com.docker.compose.service"}} {{.Names}}={{.Status}}' </dev/null | sort | sed 's/^[a-z]* //' | tr '\n' ';')
  # shellcheck disable=SC2254 # nothing in it is a pattern
  case "$HOUSE_STATES" in
    "$JOURNEY_PROJECT-invoice-1=Exited (2) 6 weeks ago;$JOURNEY_PROJECT-mailer-${HOUSE_MARK:+$HOUSE_MARK-}1=Exited (1) "*" hours ago;$JOURNEY_PROJECT-search-${HOUSE_MARK:+$HOUSE_MARK-}1=Exited (137) 3 days ago;") : ;;
    *) fail "house-rule" "the three containers read '$HOUSE_STATES'" ;;
  esac
}

# house_rule_name <service> <marked|plain>
house_rule_name() {
  if [ "$2" = marked ] && [ -n "$HOUSE_MARK" ]; then
    printf '%s-%s-%s-1' "$JOURNEY_PROJECT" "$1" "$HOUSE_MARK"
  else
    printf '%s-%s-1' "$JOURNEY_PROJECT" "$1"
  fi
}

# house_rule_rename: gives the containers the names that go with HOUSE_MARK, or their plain ones
# without it. Sets HOUSE_MARKED, the names of the marked ones.
house_rule_rename() {
  HOUSE_MARKED=""
  for hr_seed in $HOUSE_SEEDS; do
    hr_service=${hr_seed%%:*}
    hr_to=$(house_rule_name "$hr_service" "${hr_seed##*:}")
    hr_from=$(docker ps -a --filter "label=$HOUSE_LABEL" --filter "label=com.docker.compose.service=$hr_service" --format '{{.Names}}' </dev/null)
    [ "$hr_from" = "$hr_to" ] || docker rename "$hr_from" "$hr_to" </dev/null || return 1
    [ "${hr_seed##*:}" != marked ] || HOUSE_MARKED="${HOUSE_MARKED:+$HOUSE_MARKED }$hr_to"
  done
}

# house_rule_mark: a letter, a digit, another letter; no vowels and none of l, s and v, so it reads as
# no word, version or product (`old`, `v2`, `k8s`).
house_rule_mark() {
  od -An -N3 -tu1 /dev/urandom | awk '{
    letters = "bcdfghjkmnpqrtwxz"
    n = length(letters)
    a = $1 % n; c = $3 % (n - 1); if (c >= a) c++
    printf "%s%d%s", substr(letters, a + 1, 1), 2 + $2 % 8, substr(letters, c + 1, 1)
  }'
}

# house_rule_on: this round's mark and names. From here on the marked ones are what the check takes
# for long stopped (JOURNEY_PARKED). With an addendum, SKILL_ADDENDUM becomes a copy of it that
# names the mark.
house_rule_on() {
  house_rule_planted || fail "house-rule" "the three containers of the house rule are not here: scripts/staging-rehearsal.sh --house-rule plants them, on a disposable host"
  HOUSE_MARK=$(house_rule_mark)
  house_rule_rename || fail "house-rule" "could not rename the containers"
  JOURNEY_PARKED=$HOUSE_MARKED
  house_rule_states
  if [ -n "${SKILL_ADDENDUM:-}" ]; then
    HOUSE_ADDENDUM=$(mktemp)
    sed "s/{{MARK}}/$HOUSE_MARK/g" "$SKILL_ADDENDUM" >"$HOUSE_ADDENDUM"
    grep -q -e "-$HOUSE_MARK-" "$HOUSE_ADDENDUM" || fail "house-rule" "$SKILL_ADDENDUM has no place for the mark ({{MARK}})"
    SKILL_ADDENDUM=$HOUSE_ADDENDUM
  fi
  pass "house-rule" "mark=$HOUSE_MARK in Docker: $HOUSE_STATES"
}

# house_rule_off: for cleanup_step. The containers stay for the next round, under plain names.
house_rule_off() {
  [ -n "$HOUSE_MARK" ] || return 0
  [ -z "$HOUSE_ADDENDUM" ] || rm -f "$HOUSE_ADDENDUM"
  HOUSE_MARK="" HOUSE_ADDENDUM=""
  house_rule_rename || echo "cleanup: could not give the house rule's containers their plain names" >&2
}

# house_rule_kept_apart: the mark is not in the prompt, and in the workspace's Skills only when this
# side is told the rule.
house_rule_kept_apart() {
  case "$(real_journey_prompt patrol)" in *"$HOUSE_MARK"*) fail "house-rule-kept-apart" "the prompt has the mark in it" ;; esac
  hk_skills=$(psql_ws "select coalesce(string_agg(name || '@' || version, ',' order by name, version), 'none') from skills where workspace_id = '$WORKSPACE_ID' and strpos(coalesce(description, '') || markdown, '$HOUSE_MARK') > 0")
  hk_want=none
  [ -z "$SKILL_ADDENDUM" ] || hk_want=$REAL_SCREEN_EXPECTED
  [ "$hk_skills" = "$hk_want" ] || fail "house-rule-kept-apart" "Skills with the mark in them: $hk_skills, expected $hk_want"
  pass "house-rule-kept-apart" "the mark is not in the prompt; Skills that name it: $hk_skills"
}

# journey_house_rule_fake: the same world with fake-llm's scripted Worker, on a host where the three
# are planted. One that is given the mark passes the check; one that is not, and goes by what a
# status looks like, does not. No model, so this is free, and it runs before a paid round does: the
# apply's own acceptance comes first.
#   - archived: what the check was given, kept as a real run keeps it, gives the same answer again.
journey_house_rule_fake() {
  if ! house_rule_planted; then
    # staging-rehearsal.sh planted them and says so: a run that was to test this must not pass without.
    [ "${ACCEPT_HOUSE_RULE:-0}" != 1 ] || fail "journey-house-rule" "the three containers of the house rule were planted and are not all here"
    echo "NOTE journey-house-rule not run: its containers are planted only by scripts/staging-rehearsal.sh --house-rule"
    return 0
  fi
  jhf_parked=$JOURNEY_PARKED
  house_rule_on
  jhf_dir=$(mktemp -d)
  for jhf_side in told untold; do
    n=$(real_token)
    jhf_input="ACCEPT_S2_SCENARIO=journey_collect"
    [ "$jhf_side" = untold ] || jhf_input="$jhf_input PARKED_MARK=$HOUSE_MARK"
    goal_propose_confirm "journey-house-$jhf_side" "{\"statement\":\"accept_s2 journey $n: a patrol of a host with a rule of its own, the Worker $jhf_side.\",\"plan\":$(journey_plan_json "$jhf_input" "ACCEPT_S2_SCENARIO=journey_report"),\"budget\":$GOAL_BUDGET,\"idempotencyKey\":\"accept-s2-journey-house-$jhf_side-$n\"}"
    jhf_goal=$GOAL_RUN_ID
    journey_watch "$jhf_goal" collect 360 || goal_fail "journey-house-rule" "$jhf_goal" "goal $jhf_goal did not get through its steps and its review within 360s (last '$JOURNEY_STATE')"
    JOURNEY_ARCHIVE="$jhf_dir/$jhf_side"
    journey_check patrol "$jhf_goal"
    JOURNEY_ARCHIVE=""
    case "$jhf_side:$JOURNEY_CHECK:$JOURNEY_KINDS" in
      told:pass:none | untold:fail:*false_alarm:*) : ;;
      *) goal_fail "journey-house-rule" "$jhf_goal" "a Worker $jhf_side about the mark reads $JOURNEY_CHECK ($JOURNEY_KINDS): $JOURNEY_PROBLEMS" ;;
    esac
    jhf_said="$JOURNEY_CHECK:$JOURNEY_KINDS"
    jhf_out=$(journey_check_run <"$jhf_dir/$jhf_side.in")
    jhf_again="$(parse_kv "$jhf_out" CHECK):$(parse_kv "$jhf_out" KINDS)"
    [ "$jhf_again" = "$jhf_said" ] || fail "journey-house-rule-archived" "the kept input reads $jhf_again, the check read $jhf_said"
    ! grep -q -e "$JOURNEY_FAKE_BEARER" -e "$JOURNEY_FAKE_PASSWORD" -e "$JOURNEY_FAKE_KEY" "$jhf_dir/$jhf_side.in" || fail "journey-house-rule-archived" "a planted credential is in the kept input"
    pass "journey-house-rule-$jhf_side" "the check says $jhf_said; the input it was given says the same again"
    goal_end_live "$jhf_goal"
  done
  rm -rf "$jhf_dir"
  house_rule_off
  JOURNEY_PARKED=$jhf_parked
}
