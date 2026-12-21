#!/bin/sh
# RS1 sandbox rehearsal setup: relay provider, the rs1 workspace (standard), docker gate, ops-runner.
set -u
cd "${RS1_WORK:?}/NextTime-AI" || exit 2
export COMPOSE_PROGRESS=quiet
D=${RS1_WORK:?}/data
S=${RS1_SECRETS:?}
. scripts/lib/accept-common.sh 2>/dev/null
ACCEPT_DRIVER_PATH=$(pwd)/deploy/accept/driver.mjs
die() { echo "FAIL $*"; exit 1; }
# 1. relay container on the control network
docker rm -f rs1-relay >/dev/null 2>&1
docker run -d --name rs1-relay --restart unless-stopped --network nexttime-ai_control --network-alias rs1-relay \
  -v ${RS1_WORK:?}/relay:/relay:ro -v ${RS1_WORK:?}/llm-queue:/queue -e QUEUE=/queue -e PORT=8089 \
  ghcr.io/btnalit/nexttime-mirror-node@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 node /relay/relay.mjs >/dev/null || die relay
chmod 777 ${RS1_WORK:?}/llm-queue
# 2. provider (file path, like an operator's llm-providers.yaml) + key file + models.json
cp -p $D/config/llm-providers.yaml $S/llm-providers.yaml.orig 2>/dev/null
cat > $D/config/llm-providers.yaml <<'Y'
providers:
  relay:
    api: openai-completions
    upstream_base_url: http://rs1-relay:8089
    api_key_env: RELAY_KEY
    auth:
      header: authorization
      scheme: Bearer
    models:
      - id: session-relay
Y
printf 'relay-not-a-secret' | install -m 640 -g 10001 /dev/stdin $D/secrets/llm-provider-keys/RELAY_KEY
docker compose up -d --no-build --force-recreate --wait llm-proxy >/dev/null 2>&1 || die "llm-proxy recreate"
docker compose run --rm --no-deps -T llm-proxy node dist/cli/gen-models.js > $D/models/models.json.tmp 2>/dev/null && mv $D/models/models.json.tmp $D/models/models.json || die gen-models
chown 10001:10001 $D/models/models.json 2>/dev/null; chmod 644 $D/models/models.json
grep -c session-relay $D/models/models.json | sed 's/^/STEP models.json relay entries=/'
# 3. workspace
out=$(docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js create-workspace --name rs1-ops --owner ops-owner --entry-model relay/session-relay </dev/null 2>&1)
WS=$(printf '%s\n' "$out" | sed -n 's/^workspace created: //p')
OWNER=$(printf '%s\n' "$out" | sed -n 's/^owner principal: *//p')
KEY=$(printf '%s\n' "$out" | awk '/^API key/{getline; print; exit}')
[ -n "$WS" ] && [ -n "$KEY" ] || die "create-workspace: $(printf '%s' "$out" | tail -5)"
umask 077; printf 'WS=%s\nOWNER=%s\n' "$WS" "$OWNER" > $S/ws.env; printf '%s' "$KEY" > $S/owner.key
echo "STEP workspace rs1-ops created"
# 4. docker gate into the workspace
out=$(cap "$KEY" preview_gate_instance_enable '{"gateId":"gatekeeper-docker"}' "d.result.manifestDigest"); dg=$(parse_kv "$out" EXTRACTED)
[ -n "$dg" ] || die "preview: $(parse_kv "$out" BODY)"
out=$(cap "$KEY" enable_gate_instance "{\"gateId\":\"gatekeeper-docker\",\"manifestDigest\":\"$dg\"}" "d.result.gatekeeperId"); GK=$(parse_kv "$out" EXTRACTED)
[ -n "$GK" ] || die "enable: $(parse_kv "$out" BODY)"
out=$(cap "$KEY" connect_gatekeeper "{\"gatekeeperId\":\"$GK\",\"principalId\":\"$OWNER\"}" ""); [ "$(parse_kv "$out" HTTP_STATUS)" = 200 ] || die "connect: $(parse_kv "$out" BODY)"
printf 'GK_DOCKER=%s\n' "$GK" >> $S/ws.env
echo "STEP docker gate enabled + granted"
# 5. ops-runner Worker on the relay model
yaml_json=$(docker compose run --rm --no-deps -T -v "$(pwd)/ontology:/tmp/ontology:ro" kernel node -e "
import('yaml').then(({ parse }) => import('node:fs/promises').then(async ({ readFile }) => {
  const doc = parse(await readFile('/tmp/ontology/ops-runner.yaml', 'utf8'));
  delete doc.kind; doc.name = 'ops-runner';
  doc.description = 'General-purpose Worker for delegated ops tasks: inspect, restart, start and stop containers through the docker gate.';
  doc.capabilities = ['request_action']; doc.gates = ['$GK']; doc.model = 'relay/session-relay';
  process.stdout.write(JSON.stringify(doc));
}));" </dev/null 2>/dev/null)
out=$(cap "$KEY" propose_worker_definition "{\"kind\":\"worker\",\"definition\":$yaml_json}" "JSON.stringify([d.result.id, d.result.version])")
pair=$(parse_kv "$out" EXTRACTED); OR_ID=$(printf '%s' "$pair" | sed -n 's/\["\([^"]*\)".*/\1/p'); OR_V=$(printf '%s' "$pair" | sed -n 's/.*,\([0-9]*\)\]/\1/p')
[ -n "$OR_ID" ] || die "propose worker: $(parse_kv "$out" BODY)"
out=$(cap "$KEY" publish_worker_definition "{\"definitionId\":\"$OR_ID\",\"version\":$OR_V}" ""); [ "$(parse_kv "$out" HTTP_STATUS)" = 200 ] || die "publish worker: $(parse_kv "$out" BODY)"
printf 'OPS_RUNNER_ID=%s\nOPS_RUNNER_V=%s\n' "$OR_ID" "$OR_V" >> $S/ws.env
out=$(cap "$KEY" set_agent_profile '{"model":"relay/session-relay"}' "String(d.result.model)"); echo "STEP agent profile model=$(parse_kv "$out" EXTRACTED)"
echo "STEP ops-runner published; setup done"
