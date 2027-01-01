#!/bin/sh
# check-docker-proxies.sh — does each docker-socket-proxy that has a rule file of its own (legacy
# 1164) run under the rules of this checkout, and does nothing it serves run into them? Asked of a
# running stack; read-only.
#
# Usage (from the checkout root, against a stack that is up):
#   sh scripts/check-docker-proxies.sh
# Environment:
#   COMPOSE      the compose command (default `docker compose`)
#   LOGS_SINCE   optional: count refused requests only since this time (RFC 3339, as
#                `docker compose logs --since` takes it); default: the container's whole log
#
# For each proxy:
#   PASS/FAIL healthy   its container is healthy
#   PASS/FAIL rules     the configuration it runs under is the checkout's file, listening on :2375
#   PASS/FAIL log       it refused nothing: a 403 of its own is a request its client does not make
#   PASS/FAIL probes    asked from its client's container, what the client needs is a 200 and what
#                       the rules do not name is a 403
# Prints statuses and counts only, nothing a container or a log holds. The refused probes would be
# harmless under any rules: the Engine's version, and a container that does not exist. They carry
# the name of this check, so that a later run does not count them.
# Exit 0 only when every check passes.

set -u

COMPOSE=${COMPOSE:-docker compose}
MARK=nexttime-proxy-check
failed=0
pass() { echo "PASS $1 $2"; }
fail() { echo "FAIL $1 $2"; failed=1; }

tmp=$(mktemp) || { echo "FAIL setup mktemp"; exit 1; }
trap 'rm -f "$tmp"' EXIT

# check <proxy service> <client service> <rule file> <a request the client needs>…
check() {
  proxy=$1 client=$2 rules=$3
  shift 3

  # shellcheck disable=SC2086 # COMPOSE is a command line on purpose, here and below
  health=$($COMPOSE ps --format '{{.Health}}' "$proxy" 2>/dev/null </dev/null)
  [ "$health" = healthy ] && pass healthy "$proxy" ||
    fail healthy "$proxy is '${health:-not running}' — read: $COMPOSE logs --tail 20 $proxy"

  # The image's entrypoint writes the mounted file here with the address filled in.
  if ! $COMPOSE exec -T "$proxy" cat /tmp/haproxy.cfg >"$tmp" 2>/dev/null </dev/null; then
    fail rules "$proxy: could not read its /tmp/haproxy.cfg"
  elif sed 's|\${BIND_CONFIG}|:2375|' "$rules" | cmp -s - "$tmp"; then
    pass rules "$proxy runs under $rules"
  else
    fail rules "$proxy does not run under this checkout's $rules"
  fi

  if ! $COMPOSE logs --no-color --no-log-prefix ${LOGS_SINCE:+--since "$LOGS_SINCE"} "$proxy" >"$tmp" 2>/dev/null </dev/null; then
    fail log "$proxy: could not read its log"
  else
    # `<NOSRV>`: the proxy's own answer, not one the Engine gave.
    refused=$(grep '/<NOSRV> [-+0-9/]* 403 ' "$tmp" | grep -vc "$MARK")
    [ "$refused" -eq 0 ] && pass log "$proxy refused=0" ||
      fail log "$proxy refused=$refused — requests $client is not known to make; read them: $COMPOSE logs $proxy | grep ' 403 '"
  fi

  # shellcheck disable=SC2016 # JavaScript, not shell
  answers=$($COMPOSE exec -T "$client" node -e '
    const [base, ...paths] = process.argv.slice(1);
    (async () => {
      const statuses = [];
      for (const path of paths) {
        const answer = await fetch(base + path, { signal: AbortSignal.timeout(10_000) });
        await answer.body?.cancel();
        statuses.push(answer.status);
      }
      console.log(statuses.join(" "));
    })().catch((error) => console.log(`no answer: ${error.cause?.code ?? error.name}`));
  ' "http://$proxy:2375" "$@" "/version?$MARK" "/containers/$MARK/top" 2>/dev/null </dev/null)
  expected=
  for _ in "$@"; do expected="${expected}200 "; done
  expected="${expected}403 403"
  [ "$answers" = "$expected" ] && pass probes "$proxy from $client: $answers" ||
    fail probes "$proxy from $client: '$answers', expected '$expected' ($* /version /containers/$MARK/top)"
}

check docker-socket-proxy-gate gatekeeper-docker deploy/docker-proxy-gate/haproxy.cfg.template \
  /_ping /containers/json

exit "$failed"
