#!/bin/sh
# shellcheck shell=sh
# scripts/lib/restart-target.sh — sourced by scripts/accept_s2.sh and scripts/demo.sh (legacy 1153).
#
# Both restart one throwaway container through the docker gate. That gate changes only the compose
# projects a platform administrator listed on its instance, and never the project it runs in — the
# platform's (gatekeepers/docker/README.md) — so the throwaway container runs in a project of its
# own: the same service of docker-compose.yml, started under another project name. These functions
# start and remove it, and list that one project on the gate instance for as long as the script
# needs it. The script holds no administrator login, so the listing is SQL, like the enable beside
# it (accept_s2.sh connections_step); it only ever adds or removes this one project, and puts back
# "never set" if that is what it found: a list left set would silence the console's reminder that
# nobody has set one. So the caller takes the project off on every way out, from a trap that ignores
# further signals first; and a run that was killed outright is made good by the next one.
#
# The caller defines psql_ws (one scalar from the platform's database). Every function returns 1
# with RESTART_TARGET_ERROR set when it could not do its work.

# scripts/apply-release.sh names the same project in its check for fixtures left running.
RESTART_TARGET_PROJECT=nexttime-accept-target
RESTART_TARGET_ID=""
RESTART_TARGET_ERROR=""
# What restart_target_allow found, for restart_target_disallow: unset | unlisted | listed.
# Empty: it has not run, and there is nothing to put back.
RESTART_TARGET_LIST_WAS=""

restart_target_compose() {
  docker compose -p "$RESTART_TARGET_PROJECT" --profile accept-s2 "$@" </dev/null
}

# Starts the container and sets RESTART_TARGET_ID to its full id.
restart_target_up() {
  _rt_out=$(restart_target_compose up -d accept-s2-restart-target 2>&1) || {
    RESTART_TARGET_ERROR="docker compose -p $RESTART_TARGET_PROJECT up accept-s2-restart-target failed: $(printf '%s' "$_rt_out" | tail -20)"
    return 1
  }
  _rt_id=$(restart_target_compose ps -q accept-s2-restart-target 2>/dev/null)
  [ -z "$_rt_id" ] || RESTART_TARGET_ID=$(docker inspect "$_rt_id" --format '{{.Id}}' 2>/dev/null)
  [ -n "$RESTART_TARGET_ID" ] || {
    RESTART_TARGET_ERROR="accept-s2-restart-target container id not found in compose project $RESTART_TARGET_PROJECT"
    return 1
  }
}

# Lists the project on the docker gate's instance, beside whatever the administrator listed. A list
# that holds this project and nothing else was never the administrator's: only these scripts use the
# name, so a run that could not clean up left it on a list nobody had set.
restart_target_allow() {
  _rt_was=$(psql_ws "select case when change_scope_allowed is null or change_scope_allowed = array['$RESTART_TARGET_PROJECT'] then 'unset' when '$RESTART_TARGET_PROJECT' = any(change_scope_allowed) then 'listed' else 'unlisted' end from gate_instances where gate_id='gatekeeper-docker'")
  case "$_rt_was" in
    listed) RESTART_TARGET_LIST_WAS=$_rt_was; return 0 ;;
    unset | unlisted) ;;
    *)
      RESTART_TARGET_ERROR="could not read which compose projects gatekeeper-docker may change (got '$_rt_was')"
      return 1
      ;;
  esac
  RESTART_TARGET_LIST_WAS=$_rt_was
  psql_ws "update gate_instances set change_scope_allowed = array_append(coalesce(change_scope_allowed, '{}'), '$RESTART_TARGET_PROJECT'), updated_at = now() where gate_id='gatekeeper-docker' and not ('$RESTART_TARGET_PROJECT' = any(coalesce(change_scope_allowed, '{}')))" >/dev/null
  [ "$(psql_ws "select ('$RESTART_TARGET_PROJECT' = any(change_scope_allowed))::text from gate_instances where gate_id='gatekeeper-docker'")" = "true" ] || {
    RESTART_TARGET_ERROR="could not list compose project $RESTART_TARGET_PROJECT on gatekeeper-docker"
    return 1
  }
}

# Takes the project off the list again. A list that was never set goes back to never set, unless an
# administrator set one meanwhile.
restart_target_disallow() {
  case "$RESTART_TARGET_LIST_WAS" in
    unset) _rt_value="nullif(array_remove(change_scope_allowed, '$RESTART_TARGET_PROJECT'), '{}')" ;;
    unlisted) _rt_value="array_remove(change_scope_allowed, '$RESTART_TARGET_PROJECT')" ;;
    *) return 0 ;;
  esac
  psql_ws "update gate_instances set change_scope_allowed = $_rt_value, updated_at = now() where gate_id='gatekeeper-docker'" >/dev/null
  [ "$(psql_ws "select ('$RESTART_TARGET_PROJECT' = any(coalesce(change_scope_allowed, '{}')))::text from gate_instances where gate_id='gatekeeper-docker'")" = "false" ] || {
    RESTART_TARGET_ERROR="compose project $RESTART_TARGET_PROJECT is still on the list of projects gatekeeper-docker may change — take it off on the integrations page"
    return 1
  }
  RESTART_TARGET_LIST_WAS=""
}

restart_target_down() {
  _rt_out=$(restart_target_compose rm -sf accept-s2-restart-target 2>&1) || {
    RESTART_TARGET_ERROR="docker compose -p $RESTART_TARGET_PROJECT rm -sf accept-s2-restart-target failed: $(printf '%s' "$_rt_out" | tail -20)"
    return 1
  }
}
