#!/bin/sh
# shellcheck shell=sh
# scripts/lib/rollback-orphans.sh — sourced by scripts/staging-rehearsal.sh (legacy 1098).
#
# rollback_orphans <ref> prints, space-separated and sorted, the services the compose project in
# the current directory defines (in any profile) that <ref>'s docker-compose.yml does not. Rolled
# back to <ref>, their containers are orphans of its project: compose warns about them on stderr
# on every command, and a step of <ref>'s acceptance that reads stderr then fails on that instead
# of on anything the rollback is about (v0.70.1's ops-runner-yaml after attachment-parser was
# added, AT4e's rehearsal). release.md tells the operator to remove them before rolling back
# (§3.257: `docker compose rm -sf attachment-parser`); the rehearsal does the same.
#
# Both lists span every profile, so a service <ref> keeps behind a profile is never listed (the
# compose CLI this was written against lists every profile once interpolation is off; `--profile
# '*'` says so for one that does not), and neither is read with interpolation, so neither needs
# the other version's variables. Prints
# nothing when there is no such service; returns 1, printing nothing, when either list cannot be
# read (no <ref>, no compose file, no docker compose CLI).
rollback_orphans() {
  _ro_old=$(git show "$1:docker-compose.yml" 2>/dev/null |
    docker compose -f - --profile '*' config --services --no-interpolate 2>/dev/null) || return 1
  [ -n "$_ro_old" ] || return 1
  _ro_new=$(docker compose --profile '*' config --services --no-interpolate </dev/null 2>/dev/null) ||
    return 1
  [ -n "$_ro_new" ] || return 1
  printf '%s\n' "$_ro_new" | grep -vxF "$_ro_old" | sort | tr '\n' ' ' | sed 's/ $//'
}
