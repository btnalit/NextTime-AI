#!/bin/sh
# check-docker-proxies.sh — does each docker-socket-proxy run under the rule file this checkout has for
# it (legacies 1164, 1281), and does nothing it serves run into them? Asked of a running stack;
# read-only.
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
#   PASS/FAIL probes    asked from its client's container, what the client needs is a 200 and what
#                       the rules do not name is a 403
#   PASS/FAIL log       it refused nothing but those probes: a 403 of its own is a request its client
#                       does not make
# Prints statuses and counts only, nothing a container or a log holds. The refused probes would be
# harmless under any rules: the Engine's version, and a container that does not exist. They carry
# the name of this check, and only these very two requests are not counted.
# Exit 0 only when every check passes.

set -u

COMPOSE=${COMPOSE:-docker compose}
MARK=nexttime-proxy-check
# The two refused probes as the log has them.
version="\"GET /version?$MARK HTTP/1.1\""
nobody="\"GET /containers/$MARK/top HTTP/1.1\""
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

  # After the probes: the two just refused must be in it, or a count of 0 only says that this no
  # longer reads the log's format. `<NOSRV>`: the proxy's own answer, not one the Engine gave.
  for wait in 0 1 2; do
    sleep "$wait"
    if ! $COMPOSE logs --no-color --no-log-prefix ${LOGS_SINCE:+--since "$LOGS_SINCE"} "$proxy" >"$tmp" 2>/dev/null </dev/null; then
      fail log "$proxy: could not read its log"
      return
    fi
    own=$(grep '/<NOSRV> [-+0-9/]* 403 ' "$tmp" | grep -cF -e "$version" -e "$nobody")
    [ "$own" -lt 2 ] || break
  done
  refused=$(grep '/<NOSRV> [-+0-9/]* 403 ' "$tmp" | grep -vcF -e "$version" -e "$nobody")
  if [ "$refused" -ne 0 ]; then
    fail log "$proxy refused=$refused — requests $client is not known to make; read them: $COMPOSE logs $proxy | grep ' 403 '"
  elif [ "$own" -lt 2 ]; then
    fail log "$proxy: the two probes it has to refuse are not in its log as refused, so refused=0 says nothing"
  else
    pass log "$proxy refused=0"
  fi
}

# `until`: a stream of events that ends at once. agent-host's one request opens a container's stdin; it
# is not asked here, its turns in the acceptance are what shows it passes.
check docker-socket-proxy worker-supervisor deploy/docker-proxy-runtime/haproxy.cfg.template \
  /_ping /containers/json /networks '/events?until=1'
check docker-socket-proxy-images worker-supervisor deploy/docker-proxy-images/haproxy.cfg.template \
  /_ping /images/json
check docker-socket-proxy-gate gatekeeper-docker deploy/docker-proxy-gate/haproxy.cfg.template \
  /_ping /containers/json
check docker-socket-proxy-collector collector-host-inventory deploy/docker-proxy-collector/haproxy.cfg.template \
  /_ping /info /containers/json /images/json /networks /volumes

exit "$failed"
