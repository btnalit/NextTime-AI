#!/bin/sh
# scripts/journey-prompt.sh — prints one read-only journey's prompt with its places filled in, ready to
# send to the workspace's entry agent. The text is deploy/accept-s2/journeys/<journey>.txt, the one
# staging runs, so there is no second copy to keep in step.
#
#   sh scripts/journey-prompt.sh patrol [PARKED=<containers>] [NO_LOGS=<containers>] [RECENT=<time>]
#   sh scripts/journey-prompt.sh images
#   sh scripts/journey-prompt.sh logs LOG_PROJECT=<compose project> LAST_CHANGE=<from - to, or 无> [NO_LOGS=<containers>]
#   sh scripts/journey-prompt.sh watch AT=<HH:MM> [PARKED=<containers>]
#   sh scripts/journey-prompt.sh checkpoint
#
#   A value with a space needs quotes around the whole item: 'LAST_CHANGE=12-25 06:00 - 06:40 UTC'
#
#   DATE and NOW are this machine's, unless given. PARKED: known long stopped. NO_LOGS: logs that must
#   not be read. LAST_CHANGE: the last upgrade, acceptance or restart, with its time zone; it has no
#   default, because errors of that time are otherwise reported as problems of now.
#   The platform's own services: their logs are read only once a platform administrator named them on
#   the docker gate's instance (docs/runbooks/host-gatekeepers.md §5). Otherwise the steps are refused.
#
#   TEMPLATES=<dir> reads <dir>/<journey>.txt instead, from the repository root (the skill screen,
#   scripts/lib/accept-s2-skill-screen.sh).
#
# It only prints. A place it has no value for is an error, never left in the text.
set -eu
cd "$(dirname "$0")/.."

usage() {
  sed -n '6,18p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 1
}

[ "$#" -ge 1 ] || usage
journey=$1
case "$1" in
  patrol | images | logs | watch | checkpoint) shift ;;
  *) usage ;;
esac

DATE=$(date +%m-%d) NOW=$(date '+%m-%d %H:%M %Z')
NO_LOGS=无 PARKED=无 RECENT='1 小时' LAST_CHANGE='' LOG_PROJECT='' AT='' TEMPLATES=deploy/accept-s2/journeys
for pair in "$@"; do
  value=${pair#*=}
  case "$pair" in
    DATE=*) DATE=$value ;;
    NOW=*) NOW=$value ;;
    NO_LOGS=*) NO_LOGS=$value ;;
    PARKED=*) PARKED=$value ;;
    RECENT=*) RECENT=$value ;;
    LAST_CHANGE=*) LAST_CHANGE=$value ;;
    LOG_PROJECT=*) LOG_PROJECT=$value ;;
    AT=*) AT=$value ;;
    TEMPLATES=*) TEMPLATES=$value ;;
    *) usage ;;
  esac
done
export DATE NOW NO_LOGS PARKED RECENT LAST_CHANGE LOG_PROJECT AT

# Through the environment, so no character of a value means anything to awk.
awk '
  {
    out = ""
    while (match($0, /[{][{][A-Z_]+[}][}]/)) {
      name = substr($0, RSTART + 2, RLENGTH - 4)
      if (ENVIRON[name] == "") missing[name] = 1
      out = out substr($0, 1, RSTART - 1) ENVIRON[name]
      $0 = substr($0, RSTART + RLENGTH)
    }
    text = text out $0 "\n"
  }
  END {
    for (name in missing) { print "journey-prompt: give " name "=" > "/dev/stderr"; bad = 1 }
    if (bad) exit 1
    printf "%s", text
  }
' "$TEMPLATES/$journey.txt"
