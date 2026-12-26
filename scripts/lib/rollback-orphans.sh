#!/bin/sh
# shellcheck shell=sh
# scripts/lib/rollback-orphans.sh — sourced by scripts/staging-rehearsal.sh (legacy 1098).
#
# rollback_orphans <ref> [log] prints, space-separated and sorted, the services the current
# directory's docker-compose.yml defines (in any profile) that <ref>'s does not. Rolled
# back to <ref>, their containers are orphans of its project: compose warns about them on stderr
# on every command, and a step of <ref>'s acceptance that reads stderr then fails on that instead
# of on anything the rollback is about (v0.70.1's ops-runner-yaml after attachment-parser was
# added, AT4e's rehearsal). release.md tells the operator to remove them before rolling back
# (§3.257: `docker compose rm -sf attachment-parser`); the rehearsal does the same.
#
# Only the two tracked files are compared: a service of this host's own, in the override file a
# system was connected through (docs/runbooks/add-gatekeeper.md §4b), is in no release and stays
# defined after the rollback, so it is not an orphan and must not be removed.
#
# Both lists span every profile (`--profile '*'`), so a service <ref> keeps behind a profile is
# never listed. Both are read with the variables of the current directory's .env, the stack's own,
# as compose reads them on every command there: compose 2.38 (the CI runner's) cannot read a volume
# like `${NEXTTIME_DATA:?}/config:/data/config:ro` without interpolating it, so `--no-interpolate`
# listed nothing in the first rehearsal. Prints nothing when there is no such service; returns 1,
# printing nothing, when either list cannot be read (no <ref>, no compose file, a variable <ref>
# asks for that the .env does not set, no docker compose CLI). What git and compose say on stderr
# is appended to [log] when given (the rehearsal's stack.log, so a WARNING there shows why), else
# dropped.
rollback_orphans() {
  _ro_log=${2:-/dev/null}
  _ro_old=$(git show "$1:docker-compose.yml" 2>>"$_ro_log" |
    docker compose -f - --profile '*' config --services 2>>"$_ro_log") || return 1
  [ -n "$_ro_old" ] || return 1
  _ro_new=$(docker compose -f docker-compose.yml --profile '*' config --services </dev/null 2>>"$_ro_log") || return 1
  [ -n "$_ro_new" ] || return 1
  printf '%s\n' "$_ro_new" | grep -vxF "$_ro_old" | sort | tr '\n' ' ' | sed 's/ $//'
}
