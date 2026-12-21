#!/bin/sh
# rs1.sh — the requester's side of the RS1 rehearsal (the owner of rs1-ops), through the same driver
# the acceptance suites use. Keys come from ${RS1_SECRETS:?} (never printed).
cd "${RS1_WORK:?}/NextTime-AI" || exit 2
export COMPOSE_PROGRESS=quiet
. scripts/lib/accept-common.sh
ACCEPT_DRIVER_PATH=$(pwd)/deploy/accept/driver.mjs
. ${RS1_SECRETS:?}/ws.env
KEY=$(cat ${RS1_SECRETS:?}/owner.key)
psq() { docker compose exec -T postgres sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -F '|' -c \"$1\"" </dev/null; }
c=$1; shift
case "$c" in
  newchat) run_driver new-chat "$KEY" | grep -E '^CHAT_ID=' ;;
  say) run_driver send-only "$KEY" "$1" "$2" | grep -E '^(CHAT_ID|TURN_ID|HTTP_STATUS|ERROR)' ;;
  cap) cap "$KEY" "$1" "$2" "${3:-}" | grep -E '^(HTTP_STATUS|EXTRACTED|BODY)' | cut -c1-4000 ;;
  hist) run_driver get-history "$KEY" "$1" "JSON.stringify(d.filter(m=>m.role==='assistant').slice(-1).map(m=>m.content))" | grep -E '^EXTRACTED' | cut -c1-3000 ;;
  capa) cap "$(cat ${RS1_SECRETS:?}/approver.key)" "$1" "$2" "${3:-}" | grep -E '^(HTTP_STATUS|EXTRACTED|BODY)' | cut -c1-4000 ;;
  sql) psq "$1" ;;
  *) echo "usage: rs1.sh newchat | say <chatId> <text> | cap <name> <json> [expr] | sql <query>"; exit 2 ;;
esac
