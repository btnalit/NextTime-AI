# scripts/lib/accept-common.sh — shell helpers shared by scripts/accept_s1.sh, accept_s2.sh,
# accept_s3.sh and drill-add-gatekeeper.sh (W6, STATUS leftover 7). POSIX sh; sourced with
# `. "$(dirname "$0")/lib/accept-common.sh"` from a script that already runs from the checkout
# root (docker compose reads ./docker-compose.yml and ./.env from cwd). Before W6 every script
# carried its own copy of these helpers plus its own heredoc JS driver; the driver is now the
# single deploy/accept/driver.mjs (see its header for the subcommand contracts) and the helpers
# live here.
#
# Conventions the callers rely on:
#   - pass/fail/skip print `PASS <name> <detail>` / `FAIL <name> <detail>` / `SKIP <name>
#     <detail>`; fail aborts the whole script (exit 1) — first failure stops the run.
#   - skip counts into SKIP_COUNT / SKIP_LOG so a script can print a summary at the end.
#   - run_driver prints the driver's stdout+stderr as one blob; callers pick `KEY=value` lines out
#     of it with parse_kv (last matching line wins, so an ExperimentalWarning or compose noise on
#     stderr is harmless).
#   - Confidentiality (repo is public): keys are held in shell variables, never written to a file
#     and only ever printed through redact(). They reach the driver through the environment, never
#     as an argument of any process (R-34, see run_driver).

SKIP_COUNT=0
SKIP_LOG=""

pass() {
  printf 'PASS %s %s\n' "$1" "$2"
}

fail() {
  printf 'FAIL %s %s\n' "$1" "$2" >&2
  exit 1
}

skip() {
  printf 'SKIP %s %s\n' "$1" "${2:-}"
  SKIP_COUNT=$((SKIP_COUNT + 1))
  SKIP_LOG="${SKIP_LOG}SKIP $1 ${2:-}
"
}

# First 6 characters of a secret, for logging without exposing it ("never prints API keys or
# Handles beyond their first 6 characters").
redact() {
  prefix=$(printf '%s' "$1" | cut -c1-6)
  printf '%s...(redacted)' "$prefix"
}

# auth_header <token>: the `Authorization: Bearer` line for `curl -H @-` (R-34). Piped into curl's
# stdin by the printf builtin, the key is an argument of no process — `curl -H "...$KEY"` would put
# it in curl's /proc/<pid>/cmdline, readable by every local user.
auth_header() {
  printf 'Authorization: Bearer %s\n' "$1"
}

# Extracts the value of the last `KEY=...` line in $1's output (blob of stdout+stderr text).
parse_kv() {
  printf '%s\n' "$1" | sed -n "s/^$2=//p" | tail -n 1
}

# The driver, bind-mounted read-only from the checkout into a throwaway kernel-image container
# on the control network. The kernel image's process runs as uid 10001 — an uid unrelated to
# whoever checked out the repo — so the file must be readable by "other". A checkout under a
# permissive umask gives 644, but a hardened account (umask 027/077) yields 640/600 and every
# driver call would then fail inside the container with an opaque EACCES; the old per-script
# temp file was chmod 644'd for exactly this reason. require_driver restores that guarantee:
# best-effort `chmod a+r` (git tracks only the executable bit, so this never dirties the tree),
# then a hard check on the "other" read bit with a clear message instead of a late failure.
ACCEPT_DRIVER_PATH="${ACCEPT_DRIVER_PATH:-$PWD/deploy/accept/driver.mjs}"

# Best-effort `chmod a+r` (git tracks only the executable bit, so this never dirties the tree),
# then a hard check on the "other" read bit with a clear message instead of a late EACCES from
# inside a container running as uid 10001.
require_world_readable() {
  if [ ! -r "$1" ]; then
    echo "accept: $2 not found at $1 — run from the checkout root" >&2
    exit 1
  fi
  chmod a+r "$1" 2>/dev/null || true
  other_read=$(ls -ld "$1" | cut -c8)
  if [ "$other_read" != "r" ]; then
    echo "accept: $1 is not world-readable (uid 10001 inside a container must read it): chmod a+r it" >&2
    exit 1
  fi
}

require_driver() {
  require_world_readable "$ACCEPT_DRIVER_PATH" "driver"
}

# Runs one driver subcommand. Combines stdout+stderr into one blob for parse_kv. `</dev/null`
# because these scripts run non-interactively over ssh where stdin may not be a terminal.
#
# R-34: a key, Handle or capability params JSON (which can carry a connection secret or a gate
# credential) is never an argument of `docker compose` here or of `node` in the container — any
# local user can read /proc/<pid>/cmdline, and these suites run on the production host. Callers
# still pass them positionally; this function moves them into the environment instead: the token
# (first argument of every token-taking subcommand) becomes NT_ACCEPT_TOKEN, cap/mcp params become
# NT_ACCEPT_PARAMS, `-e NAME` (no value) copies each into the container, and the driver receives
# `env:NAME` in their place (driver.mjs resolveArg). The subshell body keeps the exports from
# outliving the call. `login <login> <password>` (S11 AA4d) moves the password the same way, and
# a console credential (`console:<workspaceId>:<session>`, driver.mjs header) is a token like any
# other.
run_driver() (
  case "$1" in
    login)
      [ "$#" -ge 3 ] || { echo "run_driver: login needs <login> <password>" >&2; exit 2; }
      NT_ACCEPT_TOKEN=$3
      export NT_ACCEPT_TOKEN
      set -- login "$2" env:NT_ACCEPT_TOKEN
      ;;
    cap | mcp)
      [ "$#" -ge 4 ] || { echo "run_driver: $1 needs <token> <name> <paramsJson>" >&2; exit 2; }
      driver_cmd=$1
      driver_name=$3
      NT_ACCEPT_TOKEN=$2
      NT_ACCEPT_PARAMS=$4
      export NT_ACCEPT_TOKEN NT_ACCEPT_PARAMS
      shift 4
      set -- "$driver_cmd" env:NT_ACCEPT_TOKEN "$driver_name" env:NT_ACCEPT_PARAMS "$@"
      ;;
    gate-host-credential)
      # S11 AA5c: the console credential and the credential JSON both through the environment.
      [ "$#" -ge 4 ] || { echo "run_driver: gate-host-credential needs <token> <gateId> <credentialJson>" >&2; exit 2; }
      NT_ACCEPT_TOKEN=$2
      NT_ACCEPT_PARAMS=$4
      export NT_ACCEPT_TOKEN NT_ACCEPT_PARAMS
      set -- gate-host-credential env:NT_ACCEPT_TOKEN "$3" env:NT_ACCEPT_PARAMS
      ;;
    send-and-wait | send-only | provider-line | isolation-check | get-history | wait-task | explorer | logout | new-chat | upload)
      [ "$#" -ge 2 ] || { echo "run_driver: $1 needs <token>" >&2; exit 2; }
      driver_cmd=$1
      NT_ACCEPT_TOKEN=$2
      export NT_ACCEPT_TOKEN
      shift 2
      set -- "$driver_cmd" env:NT_ACCEPT_TOKEN "$@"
      ;;
  esac
  docker compose run --rm --no-deps -T -e NT_ACCEPT_TOKEN -e NT_ACCEPT_PARAMS \
    -v "$ACCEPT_DRIVER_PATH:/tmp/driver.mjs:ro" kernel \
    node /tmp/driver.mjs "$@" </dev/null 2>&1
)

# run_driver_mount <host_file> <driver args...>: like run_driver, additionally bind-mounting one
# host file read-only at /tmp/mounted (W7: `transcript-stats /tmp/mounted` reads a Worker's pi
# session JSONL from ${NEXTTIME_DATA}/workspaces/tasks/<taskId>/...). The file must be readable by
# the kernel image's non-root user — same umask caveat require_world_readable documents.
run_driver_mount() {
  mount_src=$1
  shift
  docker compose run --rm --no-deps -T -v "$ACCEPT_DRIVER_PATH:/tmp/driver.mjs:ro" \
    -v "$mount_src:/tmp/mounted:ro" kernel node /tmp/driver.mjs "$@" </dev/null 2>&1
}

# One capability call: cap <token> <capabilityName> <paramsJson> [extractExpr]. Prints the
# HTTP_STATUS=/BODY=/EXTRACTED= blob; callers extract with parse_kv.
cap() {
  run_driver cap "$1" "$2" "$3" "${4:-}"
}

# publish_manifest_as_read <token> <gatekeeperId>: reads the gatekeeper's drafts with
# list_operations, then publishes the manifest naming exactly those (name + draftDigest) — review
# #493 on #592: the kernel refuses 409 draft_changed, publishing nothing, when a draft it would
# publish is not named or changed since. Prints publish_manifest's blob (or list_operations' on a
# failed read); callers check HTTP_STATUS with parse_kv as for cap.
publish_manifest_as_read() {
  drafts_out=$(cap "$1" list_operations "{\"gatekeeperId\":\"$2\"}" \
    "JSON.stringify(d.result.items.filter(o=>o.status==='draft'&&o.draftDigest).map(o=>({name:o.name,draftDigest:o.draftDigest})))")
  if [ "$(parse_kv "$drafts_out" HTTP_STATUS)" != "200" ]; then
    printf '%s\n' "$drafts_out"
    return 0
  fi
  cap "$1" publish_manifest "{\"gatekeeperId\":\"$2\",\"drafts\":$(parse_kv "$drafts_out" EXTRACTED)}" ""
}

# Polls one gate's /gate/health (control-network-only, no host port) from inside the kernel
# image, sending the kernel container's own gate token as Bearer (the driver's gate-health
# subcommand). Retries for up to ~30s — gate containers take a few seconds to bind their port
# after `docker compose up -d`. Optional second argument (R-01): a host file holding a
# self-connected gate's own connection secret — mounted read-only and sent instead of the platform
# gate token, which such a gate never accepts.
wait_for_gate_health() {
  gate_url="$1"
  token_file="${2:-}"
  attempt=0
  while [ "$attempt" -lt 15 ]; do
    if [ -n "$token_file" ]; then
      out=$(run_driver_mount "$token_file" gate-health "$gate_url" /tmp/mounted)
    else
      out=$(run_driver gate-health "$gate_url")
    fi
    case "$out" in
      *OK=true*) return 0 ;;
    esac
    attempt=$((attempt + 1))
    sleep 2
  done
  return 1
}

# R-01 (maintainer decision D-01): a self-connected gate authenticates the kernel with its own
# connection secret, never the platform gate token. mint_gate_secret <ownerKey> <step> prints a
# fresh one (`mint_connection_secret` keeps only its salt, usable by one connection within 24
# hours — legacy 711); it runs inside a command substitution, so
# the caller checks for an empty result. write_gate_secret <secret> <file> puts it where the gate's
# GATE_KERNEL_TOKEN_FILE points (docker-compose.yml), readable by the gate's uid 10001 — a
# throwaway acceptance directory, like the store.key beside it.
mint_gate_secret() {
  out=$(cap "$1" mint_connection_secret "{}" "d.result.connectionSecret")
  status=$(parse_kv "$out" HTTP_STATUS)
  if [ "$status" != "200" ]; then
    echo "$2: mint_connection_secret HTTP $status: $(parse_kv "$out" BODY)" >&2
    return 1
  fi
  parse_kv "$out" EXTRACTED
}

write_gate_secret() {
  (umask 077 && printf '%s\n' "$1" >"$2") || return 1
  chmod 0644 "$2"
}

# leftover 63 (host egress / DNS jitter): retry_http_code <max_attempts> <backoff_seconds>
# <cmd...> — runs <cmd...> (its stdout must be exactly an HTTP status code, e.g. `curl -o /dev/null
# -w '%{http_code}' ...`) up to <max_attempts> times, sleeping <backoff_seconds> between tries,
# stopping at the first attempt whose output is "200". 2026-09-23 host acceptance saw the host's
# direct public-internet reachability flap (half the requests failing, recovering minutes later);
# 2026-09-25 accept_s2.sh's own step6-registered-egress-ok failed twice in a row with curl 000
# while egress-proxy's own log showed `allowed:true` / `bytesDown:0` (an upstream TLS stall, not a
# platform rejection) — a transient network condition indistinguishable, from inside the container,
# from a real regression, so this is a targeted retry on the *specific* probes that hit it, not a
# blanket retry around every acceptance step.
#
# Only ever wraps a *positive* egress probe (expects 200) — a *negative* probe (egress-internal-
# denied, step6-direct-lan-fails, step6-unregistered-source-denied: all denied-by-design) must keep
# failing closed on its first answer and must never call this helper.
#
# Callers invoke this via command substitution (`out=$(retry_http_code ...)`), which POSIX sh runs
# in a subshell — a side-channel global variable set inside this function would be lost the moment
# it returns, so the attempt count travels the only way that survives the subshell: printed on the
# same stdout line as the code, space-separated ("<code> <attempts>"). Split it back apart with
# plain parameter expansion (no external `cut`/`awk` needed):
#   out=$(retry_http_code 3 5 docker exec ... curl ... -w '%{http_code}' ...)
#   code=${out% *}
#   attempts=${out#* }
retry_http_code() {
  retry_max="$1"
  retry_backoff="$2"
  shift 2
  retry_attempt=1
  while :; do
    retry_code=$("$@" </dev/null 2>/dev/null)
    if [ "$retry_code" = "200" ] || [ "$retry_attempt" -ge "$retry_max" ]; then
      printf '%s %s' "$retry_code" "$retry_attempt"
      return 0
    fi
    sleep "$retry_backoff"
    retry_attempt=$((retry_attempt + 1))
  done
}

# --------------------------------------------------------------------------------------------
# Fake provider via compose override (W6, retrospective §5.3). `accept_provider_up` generates the
# fake-provider models.json into ${NEXTTIME_DATA}/accept/models/ and recreates llm-proxy /
# worker-supervisor / fake-llm / kernel with deploy/accept/docker-compose.fake.yml merged in (the
# kernel so its model checks read the catalog the run's llm-proxy serves);
# `accept_provider_restore` recreates the three production services from the root file alone.
# The production ${NEXTTIME_DATA}/config/llm-providers.yaml and
# ${NEXTTIME_DATA}/models/models.json are never touched.
# Scripts install `trap accept_provider_restore EXIT` (plus INT/TERM/HUP/PIPE handlers that
# restore and exit) *before* calling `accept_provider_up`, so a run that dies half-way — including
# a dropped ssh session — still leaves the host on its real provider.
# --------------------------------------------------------------------------------------------

ACCEPT_FAKE_OVERRIDE="${ACCEPT_FAKE_OVERRIDE:-$PWD/deploy/accept/docker-compose.fake.yml}"
ACCEPT_PROVIDER_SWITCHED=0
# How long to wait for agent-host's link to the recreated kernel, and how often to look (#856
# review #488 P2).
ACCEPT_KERNEL_LINK_WAIT_S="${ACCEPT_KERNEL_LINK_WAIT_S:-60}"
ACCEPT_KERNEL_LINK_POLL_S="${ACCEPT_KERNEL_LINK_POLL_S:-2}"

compose_accept() {
  docker compose -f docker-compose.yml -f "$ACCEPT_FAKE_OVERRIDE" "$@"
}

# accept_utc_now: the current time as RFC 3339 UTC, to second precision (what
# `docker compose logs --since` takes).
accept_utc_now() {
  date -u +%Y-%m-%dT%H:%M:%SZ
}

# wait_kernel_link <since>: waits until agent-host logs `kernel-link: connected` at or after
# <since> (from accept_utc_now), looking every ACCEPT_KERNEL_LINK_POLL_S seconds for up to
# ACCEPT_KERNEL_LINK_WAIT_S. `--wait` only waits for the kernel's own healthcheck: agent-host
# redials with a backoff of up to 30 s (packages/agent-host/src/kernel-link.ts), and until it is
# back every Turn the kernel starts ends `failed` at once (`startTurn with no agent-host
# connected`). Returns 0 once the line is there, 1 when the wait runs out or cannot run; then
# WKL_PROBLEM says why, when there is more to say than "the line never came": the two settings
# are not whole seconds, or `docker compose logs agent-host` itself failed the last time
# (a log driver it cannot read, say) — so a timeout does not point at the link when the log was
# never readable.
wait_kernel_link() {
  wkl_since="$1"
  wkl_waited=0
  WKL_PROBLEM=""
  case "$ACCEPT_KERNEL_LINK_WAIT_S:$ACCEPT_KERNEL_LINK_POLL_S" in
    *[!0-9:]* | :* | *:)
      WKL_PROBLEM="ACCEPT_KERNEL_LINK_WAIT_S and ACCEPT_KERNEL_LINK_POLL_S must be whole seconds (got '$ACCEPT_KERNEL_LINK_WAIT_S' and '$ACCEPT_KERNEL_LINK_POLL_S'), so the link was not waited for"
      return 1
      ;;
  esac
  while :; do
    if wkl_log=$(docker compose logs --no-log-prefix --since "$wkl_since" agent-host </dev/null 2>&1); then
      WKL_PROBLEM=""
      if printf '%s\n' "$wkl_log" | grep -qF 'kernel-link: connected'; then
        return 0
      fi
    else
      WKL_PROBLEM="'docker compose logs agent-host' itself failed the last time it was asked: $(printf '%s' "$wkl_log" | tail -3)"
    fi
    if [ "$wkl_waited" -ge "$ACCEPT_KERNEL_LINK_WAIT_S" ]; then
      return 1
    fi
    sleep "$ACCEPT_KERNEL_LINK_POLL_S"
    wkl_waited=$((wkl_waited + ACCEPT_KERNEL_LINK_POLL_S))
    # A poll interval of 0 (the unit test's) still ends: count each look as one second.
    [ "$ACCEPT_KERNEL_LINK_POLL_S" -gt 0 ] || wkl_waited=$((wkl_waited + 1))
  done
}

# Generates ${NEXTTIME_DATA}/accept/models/models.json from the fake provider file (the override
# mounts it into llm-proxy, so gen-models reads it) and brings the four services up on the
# override, waiting until they are healthy (the kernel restarts on it). Prints nothing on success;
# returns non-zero with a message on stderr otherwise.
accept_provider_up() {
  if [ ! -r "$ACCEPT_FAKE_OVERRIDE" ]; then
    echo "accept: override not found at $ACCEPT_FAKE_OVERRIDE — run from the checkout root" >&2
    return 1
  fi
  # The fake provider file is bind-mounted into llm-proxy (uid 10001) — same umask hazard as the
  # driver, same guard.
  require_world_readable "$PWD/config/llm-providers.fake.example.yaml" "fake provider file"
  mkdir -p "$NEXTTIME_DATA/accept" || return 1
  # llm-proxy (uid 10001) must traverse this directory: the override mounts it as /data/state and
  # /data/accept. Run-private files live in their own 0750 subdirectory (accept_s3.sh), never here.
  chmod 0755 "$NEXTTIME_DATA/accept" || return 1
  # The override mounts this directory as llm-proxy's /data/state: an empty provider store per run.
  rm -f "$NEXTTIME_DATA/accept/providers.json" "$NEXTTIME_DATA/accept/model-limits.json"
  # The catalog has a directory of its own: the kernel mounts it read-only as /data/models, and
  # nothing else of ${NEXTTIME_DATA}/accept — llm-proxy's state, keys.json among it — reaches the
  # kernel. Where the file was before (accept/models.json) is no longer read.
  rm -f "$NEXTTIME_DATA/accept/models.json"
  mkdir -p "$NEXTTIME_DATA/accept/models" || return 1
  chmod 0755 "$NEXTTIME_DATA/accept/models" || return 1
  if ! compose_accept run --rm --no-deps -T llm-proxy node dist/cli/gen-models.js \
      </dev/null >"$NEXTTIME_DATA/accept/models/models.json.tmp" 2>"$NEXTTIME_DATA/accept/gen-models.err"; then
    echo "accept: gen-models (fake provider) failed: $(tail -5 "$NEXTTIME_DATA/accept/gen-models.err")" >&2
    rm -f "$NEXTTIME_DATA/accept/models/models.json.tmp"
    return 1
  fi
  mv "$NEXTTIME_DATA/accept/models/models.json.tmp" "$NEXTTIME_DATA/accept/models/models.json" || return 1
  # Read inside spawned containers and the kernel as uid 10001 (see require_driver for the same
  # reasoning).
  chmod a+r "$NEXTTIME_DATA/accept/models/models.json"
  # fake-llm is a test fixture no release ships and build-images.sh never builds (profile test),
  # and `up` builds a service only when it has no image yet: a host — and a rehearsal's apply
  # phase, after the baseline built it from the previous release — kept answering with whichever
  # checkout's server.mjs built it first, so a scenario a newer checkout added never matched and
  # the entry agent replied with the echo fallback (#728, step 9). Built from this checkout on
  # every run instead: the mirrored node base plus one COPY, no package install, so nothing to
  # fetch beyond the base image; a cached no-op when server.mjs is unchanged.
  if ! build_out=$(compose_accept --profile test build fake-llm </dev/null 2>&1); then
    echo "accept: building fake-llm from this checkout failed: $(printf '%s' "$build_out" | tail -10)" >&2
    return 1
  fi
  # Marked as switched *before* the recreate: `up` can succeed for llm-proxy and then fail on
  # worker-supervisor, and the caller's EXIT trap (installed before calling this function) must
  # still restore whatever did get recreated onto the override.
  ACCEPT_PROVIDER_SWITCHED=1
  # --wait: the kernel restarts here, and the caller's next step calls it.
  up_since=$(accept_utc_now)
  if ! up_out=$(compose_accept --profile test up -d --force-recreate --wait llm-proxy worker-supervisor fake-llm kernel </dev/null 2>&1); then
    echo "accept: bringing up the fake provider failed: $(printf '%s' "$up_out" | tail -10)" >&2
    return 1
  fi
  # The run's first Turn needs agent-host linked to the restarted kernel, not just the kernel up.
  if ! wait_kernel_link "$up_since"; then
    echo "accept: the kernel restarted on the fake provider, but agent-host did not reconnect to it within ${ACCEPT_KERNEL_LINK_WAIT_S} s (no 'kernel-link: connected' in 'docker compose logs agent-host' since $up_since) — every Turn would fail with 'startTurn with no agent-host connected'; check 'docker compose ps agent-host' and its log${WKL_PROBLEM:+ ($WKL_PROBLEM)}" >&2
    return 1
  fi
  return 0
}

# Recreates llm-proxy, worker-supervisor and the kernel from the root compose file alone
# (production provider config, production models.json path), waits until they are healthy and
# agent-host is linked to the kernel again — the time production is back — and stops fake-llm.
# Idempotent; a no-op if accept_provider_up never succeeded. A failure to restore is P1
# (docs/runbooks/accept-s1.md §1): the kernel may be down or still on the fake catalog, and the
# console with it.
accept_provider_restore() {
  [ "$ACCEPT_PROVIDER_SWITCHED" -eq 1 ] || return 0
  restore_since=$(accept_utc_now)
  if ! restore_out=$(docker compose up -d --force-recreate --wait llm-proxy worker-supervisor kernel </dev/null 2>&1); then
    echo "accept: P1 — restoring the production provider failed, and the kernel may be down or still on the fake catalog — run 'docker compose up -d --force-recreate --wait llm-proxy worker-supervisor kernel' by hand now: $(printf '%s' "$restore_out" | tail -10)" >&2
    return 1
  fi
  # Restored either way: the services run on the production files, so running this again would
  # not help with the link.
  ACCEPT_PROVIDER_SWITCHED=0
  # fake-llm is an unauthenticated test endpoint on the control network, and nothing needs it once
  # production is back; accept_provider_up starts it again on the next run. A standalone run used
  # to leave it up until the next apply stopped it (legacy 643). Not stopping it is a warning, not
  # P1: production is already back, and apply-release.sh's fixture check (7b) still reports it.
  if ! docker compose --profile test stop fake-llm </dev/null >/dev/null 2>&1; then
    echo "accept: WARNING — could not stop fake-llm, an unauthenticated test endpoint; stop it by hand: docker compose --profile test stop fake-llm" >&2
  fi
  if ! wait_kernel_link "$restore_since"; then
    echo "accept: P1 — the production provider is restored, but agent-host did not reconnect to the kernel within ${ACCEPT_KERNEL_LINK_WAIT_S} s (no 'kernel-link: connected' in 'docker compose logs agent-host' since $restore_since), so chats fail until it does — check 'docker compose ps agent-host' and its log, and 'docker compose restart agent-host' if it stays down${WKL_PROBLEM:+ ($WKL_PROBLEM)}" >&2
    return 1
  fi
  return 0
}

# real_budget_check <step> [workspaceId]: fails <step> when llm-proxy refused a model call of this
# run's workspace ($WORKSPACE_ID, or the one given — the admin agent journey's trial workspace)
# because a budget ran out (legacy 586). From the first refusal on, every
# Turn and Worker run of the workspace fails at its first model call, so the REAL lines after it
# measure the budget, not the model: the round is void. Raise the budget (staging.yml
# `token_budget`, staging-rehearsal.sh --real-token-budget, or LLM_DAILY_TOKEN_BUDGET on a host) and
# run again. Reads llm-proxy's own refusal line (`llm-proxy: refused, workspace budget exhausted`,
# which carries workspaceId and scope), so the evidence is the proxy's, not a scenario's guess. A
# log that cannot be read is a SKIP, never a pass.
real_budget_check() {
  if ! rbc_log=$(docker compose logs --no-color --no-log-prefix llm-proxy </dev/null 2>&1); then
    skip "$1" "'docker compose logs llm-proxy' failed, so budget refusals were not checked: $(printf '%s' "$rbc_log" | tail -1)"
    return 0
  fi
  rbc_ws=${2:-$WORKSPACE_ID}
  rbc_lines=$(printf '%s\n' "$rbc_log" | grep -F 'refused, workspace budget exhausted' | grep -F "\"workspaceId\":\"$rbc_ws\"")
  if [ -z "$rbc_lines" ]; then
    pass "$1" "llm-proxy refused no model call of workspace $rbc_ws for a budget"
    return 0
  fi
  rbc_n=$(printf '%s\n' "$rbc_lines" | wc -l | tr -d ' ')
  rbc_scopes=$(printf '%s\n' "$rbc_lines" | sed -n 's/.*"scope":"\([a-z_]*\)".*/\1/p' | sort -u | tr '\n' ' ')
  fail "$1" "llm-proxy refused $rbc_n model call(s) of workspace $rbc_ws (scope: ${rbc_scopes% }): the budget ran out mid-run, so the REAL lines measure the budget, not the model; raise it and run again (docs/runbooks/host-accept-real-model.md §8)"
}

# chat_assistant_text <token> <chatId>: every assistant message of the chat, joined with spaces
# and lower-cased, printed on one line. Polls get-history until the text stops changing (up to
# ~10s): the Turn's `completed` metadata can reach the driver before the last assistant message
# is readable through get_chat_history (seen with a real model on the host — the final table
# landed a beat after `send-and-wait` returned), and a real model may also emit several assistant
# messages per Turn, so the *last* one alone is not the answer.
chat_assistant_text() {
  prev=""
  n=0
  while [ "$n" -lt 6 ]; do
    out=$(run_driver get-history "$1" "$2" "d.filter(m=>m.role==='assistant').map(m=>String(m.text||'')).join(' ').replace(/\\s+/g,' ').toLowerCase()")
    cur=$(parse_kv "$out" EXTRACTED)
    if [ -n "$cur" ] && [ "$cur" = "$prev" ]; then
      break
    fi
    prev=$cur
    n=$((n + 1))
    sleep 2
  done
  printf '%s' "$prev"
}

# reply_says_unavailable <lower-cased reply>: 1 when the reply says it could not get the answer
# ("无法…" / "not available" / …), else 0. A bounded flag for a real-model RUN line, so a miss reads
# as "the model said it could not see it" vs "it answered something else" without printing reply
# text (the repo and its run artifacts are public).
reply_says_unavailable() {
  case "$1" in
    *无法* | *不能* | *拿不到* | *看不到* | *没有权限* | *unavailable* | *"not available"* | *cannot* | *"can't"* | *"unable to"*) echo 1 ;;
    *) echo 0 ;;
  esac
}

# reply_says_running <lower-cased reply>: 1 when the reply states the container is running, else 0.
# A bare 运行 is not enough — the question itself asks for the "运行状态", so a reply echoing
# "运行状态：已停止" would match it. Negated or stopped states are checked first and win.
reply_says_running() {
  case "$1" in
    *"not running"* | *"isn't running"* | *未运行* | *没有运行* | *没在运行* | *不在运行* | *已停止* | *已退出* | *exited* | *stopped*) echo 0 ;;
    *running* | *运行中* | *正在运行*) echo 1 ;;
    *) echo 0 ;;
  esac
}

# --------------------------------------------------------------------------------------------
# Release images under test (legacy 137). Acceptance runs against the images the release put on
# the host — scripts/pull-images.sh (published, signature-verified) or scripts/build-images.sh —
# and never rebuilds a platform image from source itself: a rebuild needs npm / apt / Docker Hub
# egress at release time (the v0.43.0 S3 preflight failed on exactly that) and would replace the
# verified image under the service's local name with an unverified host build.
# --------------------------------------------------------------------------------------------

# compose_image_of <service> [compose option...]: the local image name docker compose uses for
# <service> (the same derivation as scripts/pull-images.sh's local_name_of — `config --images`
# also prints the depends_on chain's images, so keep the one name ending in -<service>). Pass
# `--profile <p>` for a service behind a profile. Prints nothing and returns 1 unless exactly one
# name resolves.
compose_image_of() {
  _ci_svc=$1
  shift
  _ci_names=$(docker compose "$@" config --images "$_ci_svc" 2>/dev/null | grep -E "^[a-z0-9][a-z0-9_.-]*-${_ci_svc}\$" || true)
  [ "$(printf '%s\n' "$_ci_names" | grep -c .)" -eq 1 ] || return 1
  printf '%s\n' "$_ci_names"
}

# image_label <image> <label>: the label's value, empty when the image has no such label.
image_label() {
  _il_v=$(docker image inspect --format "{{index .Config.Labels \"$2\"}}" "$1" 2>/dev/null)
  [ "$_il_v" = "<no value>" ] && _il_v=
  printf '%s' "$_il_v"
}

# release_image_check <image>: one line saying where a local platform image came from. A published
# image (pull-images.sh) carries .github/workflows/publish-images.yml's OCI labels — source = this
# repository, revision = the commit it was built from — and that revision must be the checkout's
# own commit, else the suite would accept another release's code: return 1. A source build
# (build-images.sh) carries no such labels and is reported as one — unless
# ACCEPT_REQUIRE_RELEASE_IMAGES=1 (apply-release.sh --pull sets it), where it too returns 1: that
# apply verified published images, so an unlabelled one means something replaced them. Missing
# image: return 2.
release_image_check() {
  _ri_id=$(docker image inspect --format '{{.Id}}' "$1" 2>/dev/null) || { echo "$1 not present"; return 2; }
  _ri_id=$(printf '%s' "${_ri_id#sha256:}" | cut -c1-12)
  _ri_rev=$(image_label "$1" org.opencontainers.image.revision)
  # The label carries the repository's own spelling (…/NextTime-AI), so compare case-blind.
  case "$(image_label "$1" org.opencontainers.image.source | tr '[:upper:]' '[:lower:]')" in
    */nexttime-ai) ;;
    *) _ri_rev= ;;
  esac
  if [ -z "$_ri_rev" ]; then
    if [ "${ACCEPT_REQUIRE_RELEASE_IMAGES:-0}" = 1 ]; then
      echo "$1 $_ri_id has no release labels, but this apply installed published images — it was replaced by a local build"
      return 1
    fi
    echo "$1 $_ri_id source build (no release labels)"
    return 0
  fi
  _ri_head=$(git rev-parse HEAD 2>/dev/null)
  _ri_ver=$(image_label "$1" org.opencontainers.image.version)
  if [ "$_ri_rev" != "$_ri_head" ]; then
    echo "$1 $_ri_id is the published ${_ri_ver:-?} image of $(printf '%s' "$_ri_rev" | cut -c1-12), but the checkout is at $(printf '%s' "$_ri_head" | cut -c1-12)"
    return 1
  fi
  echo "$1 $_ri_id published ${_ri_ver:-?} $(printf '%s' "$_ri_rev" | cut -c1-12)"
}
