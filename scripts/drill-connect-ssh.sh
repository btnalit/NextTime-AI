#!/bin/sh
# drill-connect-ssh.sh — connects an ssh system the way the console's 「接入一个系统」 launcher tells an
# administrator to, and proves the gate it leaves can read (legacy 1185). POSIX sh, run ON A
# DISPOSABLE HOST as root from the checkout root, same conventions as scripts/accept_s2.sh.
#
# Why it exists: the list once left out the ssh command policy. A gate made by it registered, looked
# healthy and refused every read, and no test followed the list. So this drill holds no copy of it:
# it takes the text from `packagedGateDeployment` (@nexttime/shared, through the kernel image) — the
# text the page shows — runs the commands and writes the files as given, and replaces only the
# placeholders the page asks the reader to replace: <target-host>, <user>, <NEXTTIME_DATA>. A step
# the list leaves out fails here.
#
# What it does:
#   1. starts a throwaway sshd (deploy/accept-s2/sshd) nobody can log in to yet: the target;
#   2. follows the list: directories, key and host key (the printed fingerprint is compared with the
#      target's own), the printed public key into the target's account, the manifest, the command
#      policy, the service in this host's docker-compose.override.yml, start;
#   3. the platform's side: the gate registers, the administrator enables it, an owner connects it
#      and grants a member, and that member's first read returns `ok`;
#   4. the way back to legacy 1185: the policy is emptied and the gate restarted. The platform must
#      show it as `misconfigured`, naming the reads it refuses — not healthy — until the policy is
#      back and the gate restarted again.
#
# Usage: sh scripts/drill-connect-ssh.sh --disposable-host [--keep]
#   --disposable-host  required: the drill writes docker-compose.override.yml and leaves a gate
#                      instance in the platform's catalog, which a host in use must not get.
#   --keep             leaves the gate, its files and the target in place, also after a failure: the
#                      rehearsal goes on with the gate through its version switch and collects its
#                      log (scripts/staging-rehearsal.sh). Without it everything but the workspace
#                      and the catalog row is removed at the end, whatever the outcome.
#
# Preconditions: postgres and kernel running; the images nexttime-ai-kernel and nexttime-ai-gate-host
# on the host (any release's `up` has them); ssh-keygen and ssh-keyscan. No docker-compose.override.yml
# yet — this drill does not edit one a person wrote.
#
# Confidentiality (repo is public): API keys are held in shell variables and printed only through
# redact(); the private key is made by the list's own command and never leaves
# secrets/gatekeepers/<system>/.

set -u

# A new id each run: the catalog keeps the row of an earlier one, already enabled.
GATE_ID=gatekeeper-drill-ssh-$(date +%s)
KEEP=0
DISPOSABLE=0
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    --disposable-host) DISPOSABLE=1 ;;
    *)
      echo "drill-connect-ssh: unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

if [ "$DISPOSABLE" -ne 1 ]; then
  echo "drill-connect-ssh: this drill adds a service and a gate instance to the host it runs on; pass --disposable-host only where that does not matter (staging, a local stack)" >&2
  exit 1
fi
if [ ! -f ./docker-compose.yml ] || [ ! -f ./.env ]; then
  echo "drill-connect-ssh: run this from the checkout root, with docker-compose.yml and .env in it" >&2
  exit 1
fi

set -a
. ./.env
set +a

if [ -z "${NEXTTIME_DATA:-}" ]; then
  echo "drill-connect-ssh: .env must set NEXTTIME_DATA" >&2
  exit 1
fi

. "$(dirname "$0")/lib/accept-common.sh"
require_driver

OVERRIDE_LINK=docker-compose.override.yml
OVERRIDE_FILE="$NEXTTIME_DATA/config/docker-compose.override.yml"
TARGET=nexttime-drill-ssh-target
TARGET_USER=testuser

# --------------------------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------------------------

psql_drill() {
  docker compose exec -T postgres sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -Atc \"$1\"" </dev/null
}

# checklist <expression over `d`>: one part of the list the page shows for GATE_ID.
checklist() {
  docker compose run --rm --no-deps -T kernel node --input-type=module -e "
    import { packagedGateDeployment } from '@nexttime/shared';
    const d = packagedGateDeployment({ kind: 'ssh', gateId: '$GATE_ID' });
    process.stdout.write($1);" </dev/null 2>/dev/null
}

# The replacements the page asks the reader for, and nothing else.
filled() {
  sed -e "s|<target-host>|$TARGET_HOST|g" -e "s|<user>|$TARGET_USER|g" -e "s|<NEXTTIME_DATA>|$NEXTTIME_DATA|g"
}

cleanup() {
  docker compose rm -sf "$GATE_ID" >/dev/null 2>&1
  docker rm -f "$TARGET" >/dev/null 2>&1
  system=${GATE_ID#gatekeeper-}
  rm -f "$OVERRIDE_LINK" "$OVERRIDE_FILE"
  rm -rf "$NEXTTIME_DATA/config/gatekeepers/$system" "$NEXTTIME_DATA/gatekeepers/$system" "$NEXTTIME_DATA/secrets/gatekeepers/$system"
  sed -i "s|^\(COMPOSE_FILE=.*\):$OVERRIDE_LINK\$|\1|" .env
  echo "cleanup: gate, files and test sshd removed; the workspace and the gate instance row stay"
}

# --------------------------------------------------------------------------------------------
# Steps
# --------------------------------------------------------------------------------------------

preflight_step() {
  running=$(docker compose ps --status running --services 2>/dev/null)
  for s in postgres kernel; do
    printf '%s\n' "$running" | grep -qx "$s" || fail preflight "not running: $s"
  done
  for tool in ssh-keygen ssh-keyscan; do
    command -v "$tool" >/dev/null 2>&1 || fail preflight "$tool is not on this host"
  done
  for existing in "$OVERRIDE_LINK" "$OVERRIDE_FILE"; do
    if [ -e "$existing" ] || [ -L "$existing" ]; then
      fail preflight "$existing is already there — remove what an earlier run kept, or run this on another host"
    fi
  done
  checklist 'd.service' | grep -qx "$GATE_ID" ||
    fail preflight "the kernel image has no packagedGateDeployment for $GATE_ID — a release from before legacy 1185?"
  tree_before=$(git status --porcelain 2>/dev/null)
  # From here on what is at these paths is this run's own.
  if [ "$KEEP" -ne 1 ]; then
    trap cleanup EXIT
    # dash runs an EXIT trap on a signal only where the signal ends in an `exit`.
    trap 'exit 130' INT TERM HUP PIPE
  fi
  pass preflight "postgres, kernel running; no override file yet; the list comes from the kernel image"
}

bootstrap_step() {
  ws_name="drill-connect-ssh-$(date +%s)"
  out=$(docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js create-workspace --name "$ws_name" --owner owner --purpose ephemeral --ttl 7d </dev/null 2>&1)
  WORKSPACE_ID=$(printf '%s\n' "$out" | sed -n 's/^workspace created: //p')
  OWNER_KEY=$(printf '%s\n' "$out" | awk '/^API key/{getline; print; exit}')
  [ -n "$WORKSPACE_ID" ] && [ -n "$OWNER_KEY" ] || fail bootstrap "create-workspace gave no workspace or key"
  out=$(docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js add-principal --workspace "$WORKSPACE_ID" --name member --role member </dev/null 2>&1)
  MEMBER_ID=$(printf '%s\n' "$out" | sed -n 's/^principal created: //p')
  MEMBER_KEY=$(printf '%s\n' "$out" | awk '/^API key/{getline; print; exit}')
  [ -n "$MEMBER_ID" ] && [ -n "$MEMBER_KEY" ] || fail bootstrap "add-principal gave no principal or key"
  pass bootstrap "workspace=$WORKSPACE_ID owner=$(redact "$OWNER_KEY") member=$(redact "$MEMBER_KEY")"
}

# The system to connect. Its entrypoint wants a file of keys that may log in: an empty one, so that
# only the key the list makes will. The container does not belong to this compose project, as the
# system behind a real gate does not: apply-release.sh would take a running accept-s2-sshd for a
# fixture an acceptance run left behind. The two empty labels override what `compose build` writes
# into the image.
target_step() {
  docker rm -f "$TARGET" >/dev/null 2>&1
  image=$(docker compose --profile accept-s2 config --images accept-s2-sshd </dev/null 2>/dev/null)
  [ -n "$image" ] || fail target "compose names no image for accept-s2-sshd"
  docker image inspect "$image" >/dev/null 2>&1 ||
    out=$(docker compose --profile accept-s2 build accept-s2-sshd </dev/null 2>&1) ||
    fail target "the test sshd image did not build: $(printf '%s' "$out" | tail -5)"
  project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$(docker compose ps -q kernel </dev/null)" 2>/dev/null)
  network=$(docker network ls -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.network=control)
  [ -n "$project" ] && [ -n "$network" ] || fail target "found no control network of this project"
  no_keys=$(mktemp) && chmod 0644 "$no_keys"
  out=$(docker run -d --name "$TARGET" --network "$network" \
    --label com.docker.compose.project= --label com.docker.compose.service= \
    -v "$no_keys:/etc/accept-s2/authorized_keys:ro" "$image" </dev/null 2>&1) ||
    fail target "the test sshd did not start: $(printf '%s' "$out" | tail -5)"
  TARGET_HOST=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$TARGET")
  [ -n "$TARGET_HOST" ] || fail target "the test sshd has no address"
  tries=0
  until ssh-keyscan -T 2 "$TARGET_HOST" 2>/dev/null | grep -q ssh-; do
    tries=$((tries + 1))
    [ "$tries" -lt 15 ] || fail target "the test sshd does not answer: $(docker logs --tail 5 "$TARGET" 2>&1)"
    sleep 1
  done
  rm -f "$no_keys"
  pass target "a test sshd is up; no key can log in to it yet"
}

checklist_step() {
  prepare=$(checklist 'd.prepare' | filled)
  out=$(printf '%s\n' "$prepare" | sh 2>&1)
  # What a person compares by eye: the fingerprint printed here, and the target's own.
  own=$(docker exec "$TARGET" ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub </dev/null | awk '{print $2}')
  [ -n "$own" ] && printf '%s\n' "$out" | grep -qF "$own" ||
    fail checklist-prepare "the preparation did not print the target's host fingerprint: $(printf '%s' "$out" | grep -v '^ssh-ed25519 ' | tail -5)"
  public_key=$(printf '%s\n' "$out" | grep '^ssh-ed25519 ' | tail -n 1)
  [ -n "$public_key" ] || fail checklist-prepare "the preparation printed no public key to add to the target"
  printf '%s\n' "$public_key" | docker exec -i "$TARGET" sh -c "cat >>/home/$TARGET_USER/.ssh/authorized_keys" ||
    fail checklist-prepare "could not add the public key to the target's account"
  pass checklist-prepare "directories, key and known_hosts made; fingerprint matches; public key added to the target"

  for file in $(checklist "d.files.map((file) => file.id).join(' ')"); do
    path=$(checklist "d.files.find((file) => file.id === '$file').path" | filled)
    checklist "d.files.find((file) => file.id === '$file').content" | filled >"$path" ||
      fail checklist-files "could not write the $file file"
    [ -s "$path" ] || fail checklist-files "the list has no text for the $file file"
    FILES="${FILES:-}${FILES:+ }$file"
  done
  # docs/runbooks/add-gatekeeper.md §4b: where .env names the compose files, the override is not
  # picked up by itself and has to be one of them.
  if grep -q '^COMPOSE_FILE=' .env; then
    sed -i "s|^COMPOSE_FILE=.*|&:$OVERRIDE_LINK|" .env
    unset COMPOSE_FILE
  fi
  out=$(docker compose config -q </dev/null 2>&1) || fail checklist-files "compose refuses the override: $(printf '%s' "$out" | tail -5)"
  pass checklist-files "written as given: $FILES"

  out=$(checklist 'd.start' | filled | sh 2>&1)
  printf '%s\n' "$out" | grep -q 'announce: registered with the kernel' ||
    fail checklist-start "the start commands did not end in 'announce: registered with the kernel': $(printf '%s' "$out" | tail -8)"
  tree_after=$(git status --porcelain 2>/dev/null)
  [ "$tree_after" = "$tree_before" ] ||
    fail checklist-start "following the list changed the checkout: $tree_after"
  pass checklist-start "the gate is up and registered; git sees no change in the checkout"
}

platform_step() {
  row=$(psql_drill "select g.status || ' ' || c.mode from gate_instances g join connectors c on c.name = g.connector where g.gate_id = '$GATE_ID'")
  [ "$row" = "discovered platform_preset" ] ||
    fail platform-registered "expected the gate 'discovered' with a 'platform_preset' connector, got '$row'"
  pass platform-registered "the gate instance is discovered, its connector platform_preset"

  # The administrator's 「启用」 as SQL, as accept_s2.sh does for the docker gate: no login here.
  psql_drill "update gate_instances set status='enabled', updated_at=now() where gate_id='$GATE_ID' and status='discovered'" >/dev/null
  out=$(cap "$OWNER_KEY" preview_gate_instance_enable "{\"gateId\":\"$GATE_ID\"}" "d.result.manifestDigest")
  digest=$(parse_kv "$out" EXTRACTED)
  [ -n "$digest" ] || fail platform-connect "preview_gate_instance_enable HTTP $(parse_kv "$out" HTTP_STATUS): $(parse_kv "$out" BODY)"
  out=$(cap "$OWNER_KEY" enable_gate_instance "{\"gateId\":\"$GATE_ID\",\"manifestDigest\":\"$digest\"}" "d.result.gatekeeperId")
  gatekeeper_id=$(parse_kv "$out" EXTRACTED)
  [ -n "$gatekeeper_id" ] || fail platform-connect "enable_gate_instance HTTP $(parse_kv "$out" HTTP_STATUS): $(parse_kv "$out" BODY)"
  out=$(cap "$OWNER_KEY" connect_gatekeeper "{\"gatekeeperId\":\"$gatekeeper_id\",\"principalId\":\"$MEMBER_ID\"}" "")
  [ "$(parse_kv "$out" HTTP_STATUS)" = 200 ] || fail platform-connect "connect_gatekeeper HTTP $(parse_kv "$out" HTTP_STATUS): $(parse_kv "$out" BODY)"
  pass platform-connect "enabled by the administrator, connected by the owner, granted to a member"
}

# The point of the drill: the first read, with nothing touched since the list was followed.
read_step() {
  operation=$(checklist "JSON.parse(d.files.find((file) => file.id === 'manifest').content)[0].name")
  out=$(cap "$MEMBER_KEY" request_action "{\"gatekeeperId\":\"$gatekeeper_id\",\"operation\":\"$operation\",\"params\":{}}" "d.result.status")
  [ "$(parse_kv "$out" EXTRACTED)" = ok ] ||
    fail first-read "the member's first $operation did not succeed: HTTP $(parse_kv "$out" HTTP_STATUS) $(parse_kv "$out" BODY)"
  case "$(parse_kv "$out" BODY)" in
    *"load average"*) ;;
    *) fail first-read "$operation says ok but holds no uptime: $(parse_kv "$out" BODY)" ;;
  esac
  pass first-read "$operation -> ok on the first call, with the target's own answer"
}

# gate_shows <health> <refused operations, comma-separated>: waits for the gate's next heartbeat.
gate_shows() {
  tries=0
  while :; do
    shown=$(psql_drill "select health || ':' || array_to_string(unusable_operations, ',') from gate_instances where gate_id = '$GATE_ID'")
    [ "$shown" != "$1:$2" ] || return 0
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || return 1
    sleep 1
  done
}

health_step() {
  policy=$(checklist "d.files.find((file) => file.id === 'policy').path" | filled)
  reads=$(checklist "JSON.parse(d.files.find((file) => file.id === 'manifest').content).map((o) => o.name).join(',')")
  gate_shows ok "" || fail health-honest "the gate that can read shows '$shown', not ok"

  printf '[]\n' >"$policy"
  docker compose restart "$GATE_ID" </dev/null >/dev/null 2>&1 || fail health-honest "the gate did not restart"
  gate_shows misconfigured "$reads" ||
    fail health-honest "with an empty policy the gate shows '$shown', not misconfigured with every read it refuses ($reads)"

  checklist "d.files.find((file) => file.id === 'policy').content" | filled >"$policy"
  docker compose restart "$GATE_ID" </dev/null >/dev/null 2>&1 || fail health-honest "the gate did not restart"
  gate_shows ok "" || fail health-honest "with its policy back the gate shows '$shown', not ok"
  pass health-honest "an empty policy shows as misconfigured, naming $reads; ok again once it is back"
}

# --------------------------------------------------------------------------------------------
# Run
# --------------------------------------------------------------------------------------------

preflight_step
bootstrap_step
target_step
checklist_step
platform_step
read_step
health_step

[ "$KEEP" -eq 0 ] || echo "kept: gate=$GATE_ID, its files, $OVERRIDE_LINK and the test sshd"
echo "DRILL-CONNECT-SSH OK"
exit 0
