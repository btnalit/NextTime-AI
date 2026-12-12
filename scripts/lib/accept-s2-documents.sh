# scripts/lib/accept-s2-documents.sh — S11 C-005 AT4e (docs/attachment-parser-design-2026-12-11.md
# §10.3, §11, §12): the attachment parser runs as the design deploys it, and a PDF sent in a chat
# message is read by it, its text readable by its uploader page by page. Run by scripts/accept_s2.sh
# on the fake path (`doc_scenario_step`, right after the image scenario, before any scenario puts a
# fake-llm marker in alice's live context) and cleaned up by its cleanup_step (`doc_cleanup`).
# Sourced after accept-s2-images.sh and accept-s2-admin-agent.sh, whose administrator it may share;
# POSIX sh, same conventions (pass/fail, cap, parse_kv, run_driver, no temp file, no jq).
#
# What it proves on the stack as deployed — what the kernel's integration tests (a scripted parser)
# and the parser's own container probe (packages/attachment-parser/probe, CI only) cannot: this
# host's parser container, as compose made it, answering this host's kernel.
#   - doc-parser (always, read-only — no switch, no write, never `docker exec`, design 6.4): the
#     attachment-parser container is running, with no network (NetworkMode none), the daemon's
#     default runtime, the limits compose gives it (pids_limit 64, mem_limit 1g) and a read-only
#     root filesystem; its RestartCount is remembered for doc-parser-steady.
#   With documents on (below):
#   - doc-parser-health: the kernel's probe of it (platform_status `health`, the `attachment-parser`
#     entry; every 30 seconds, design 7.6) says `ok` within 45 s, and get_attachment_limits lets
#     alice upload a PDF;
#   - doc-upload: into a new Chat of hers, a two-page PDF (the driver's `pdf:`, one line of text a
#     page, each with this run's nonce) goes in `processing` and is `ready` within 60 s: category
#     pdf, application/pdf, 2 pages;
#   - doc-read: read_attachment as alice from the start returns the whole file in one read (both
#     pages' text, the end of the file); `{kind: pages, from: 2, to: 2}` returns the second page's
#     alone;
#   - doc-to-model: the message that carries it has a Turn that completes, and the attachment then
#     names that message. Nothing here reads the fake model's echo: that a Turn lists the file to
#     its agent and the agent reads it through read_attachment is the kernel's integration tests'
#     (attachment-parsed-reads.integration.test.ts);
#   - doc-parser-steady: after those, its RestartCount has not moved (a rise is the parent finding
#     itself tainted after a file — `container_tainted` in its log — and restarting), and its
#     pids.current (`docker stats`, the container's cgroup) is under its limit (design §11, §15);
#   - doc-off: only when this run turned documents on — once they are back as they were, PDFs are
#     `turned_off` and the next one is refused 415 unsupported_type `turned_off`, while the PDF
#     already ready still reads (its text is in the database; a read never reaches the parser). This
#     is what the operations runbook promises when documents are turned off for a parser advisory
#     (docs/runbooks/operations.md). With documents on before the run it is not turned off: one
#     PASS line says it was left out.
#
# The switches: attachments and, apart from them, documents (documents, tables and PDFs) are off
# for the whole platform until an administrator turns them on (platform settings,
# attachmentsEnabled, attachmentDocumentsEnabled). On, the scenario runs and leaves them as they
# are. Off, it runs only with ACCEPT_ATTACHMENTS=1 (scripts/staging-rehearsal.sh sets it): the run's
# platform administrator (platform_admin_login) turns them on and puts them back as soon as the
# Turn is answered — a few seconds, one Turn on the fake model. doc_cleanup puts them back when the
# scenario stops before that. Otherwise doc-parser still runs and one `NOTE documents …` line says
# the rest did not (a NOTE, not a SKIP: the run still ends in "S2 OK"). On the production host
# ACCEPT_ATTACHMENTS stays unset unless the maintainer agrees on the spot
# (docs/runbooks/host-accept-s2.md): while they are on, every member of every workspace on the host
# can upload documents. Reading platform_status takes a platform administrator, so with the switches
# already on the scenario logs one in all the same (admin_agent_cleanup demotes it at the end).
#
# Cleanup (doc_cleanup, logged, never failed; with --keep too — the switches are not a fixture): the
# switches back to what they were when this run turned them on; when that fails, one line points to
# the way by hand (docs/runbooks/host-accept-s2.md §6). The Chat and its PDF stay in the run's
# workspace, as every other row there does.

DOC_SWITCH_BEFORE=""
DOC_SWITCHED_ON=0
DOC_SWITCH_NOTE=""
DOC_SET_STATUS=""
DOC_SET_VALUES=""
DOC_PARSER_ID=""
DOC_PARSER_RESTARTS=""
DOC_CHAT_ID=""
DOC_ID=""
DOC_SIZE=""

# The limits docker-compose.yml gives the parser (its attachment-parser block, checked by
# scripts/validate-compose.mjs): pids_limit 64, mem_limit 1g.
DOC_PARSER_PIDS_LIMIT=64
DOC_PARSER_MEMORY=1073741824

# The two switches as stored, `<attachmentsEnabled>,<attachmentDocumentsEnabled>`: `true,true` when
# both are on; `false`, for each one never written, when off.
doc_switches() {
  psql_ws "select coalesce((settings->>'attachmentsEnabled')::boolean, false)::text || ',' || coalesce((settings->>'attachmentDocumentsEnabled')::boolean, false)::text from platform_settings where singleton"
}

# doc_switches_set <attachmentsEnabled> <attachmentDocumentsEnabled>: one update_platform_settings
# as the administrator. Sets DOC_SET_STATUS (its HTTP status) and DOC_SET_VALUES (the two values it
# answered, `a,b`).
doc_switches_set() {
  out=$(cap "$(admin_cred)" update_platform_settings "{\"attachmentsEnabled\":$1,\"attachmentDocumentsEnabled\":$2}" "[d.result.attachmentsEnabled, d.result.attachmentDocumentsEnabled].join(',')")
  DOC_SET_STATUS=$(parse_kv "$out" HTTP_STATUS)
  DOC_SET_VALUES=$(parse_kv "$out" EXTRACTED)
}

# The parser container as docker made it: `<running>|<network mode>|<runtime>|<pids limit>|
# <memory>|<read-only root>|<restart count>` (`|`, so an empty field keeps its place). Read-only
# (docker inspect), never `docker exec`.
doc_parser_inspect() {
  docker inspect -f '{{.State.Running}}|{{.HostConfig.NetworkMode}}|{{.HostConfig.Runtime}}|{{.HostConfig.PidsLimit}}|{{.HostConfig.Memory}}|{{.HostConfig.ReadonlyRootfs}}|{{.RestartCount}}' "$DOC_PARSER_ID" 2>&1
}

# doc-parser (header). Sets DOC_PARSER_ID and DOC_PARSER_RESTARTS.
doc_parser_check() {
  DOC_PARSER_ID=$(docker compose ps -q attachment-parser </dev/null 2>/dev/null | head -n 1)
  [ -n "$DOC_PARSER_ID" ] || fail "$1" "no attachment-parser container in this compose project — 'docker compose up -d' starts it with the rest (docs/runbooks/operations.md, 附件解析服务)"
  facts=$(doc_parser_inspect)
  default_runtime=$(docker info -f '{{.DefaultRuntime}}' 2>/dev/null)
  case "$facts" in
    true\|*\|*\|*\|*\|*\|*) : ;;
    *) fail "$1" "the attachment-parser container is not running (docker inspect: '$facts') — its log says why (docker compose logs attachment-parser); never docker exec into it" ;;
  esac
  doc_ifs=$IFS
  IFS='|'
  # shellcheck disable=SC2086 # split on | into the seven fields above
  set -- "$1" $facts
  IFS=$doc_ifs
  [ "$3" = "none" ] || fail "$1" "the attachment-parser container has network mode '$3', expected none (docker-compose.yml network_mode: none)"
  # An empty runtime is the daemon's default too (docker fills it in at create; older engines may not).
  [ -z "$4" ] || [ "$4" = "$default_runtime" ] || fail "$1" "the attachment-parser container runs on runtime '$4', expected the daemon's default '${default_runtime:-unread}' (its compose block names none)"
  [ "$5" = "$DOC_PARSER_PIDS_LIMIT" ] || fail "$1" "the attachment-parser container's pids limit is '$5', expected $DOC_PARSER_PIDS_LIMIT (pids_limit)"
  [ "$6" = "$DOC_PARSER_MEMORY" ] || fail "$1" "the attachment-parser container's memory limit is '$6' bytes, expected $DOC_PARSER_MEMORY (mem_limit 1g)"
  [ "$7" = "true" ] || fail "$1" "the attachment-parser container's root filesystem is not read-only (read_only: true)"
  DOC_PARSER_RESTARTS=$8
  pass "$1" "attachment-parser running: network none, runtime ${4:-unnamed} (the daemon's default), pids limit $5, memory 1g, read-only root; restarted $8 time(s) so far"
}

# Returns 1, after its NOTE line, when the scenario does not run (header). <check name> FAILs.
doc_switch_on() {
  DOC_SWITCH_BEFORE=$(doc_switches)
  # A platform whose settings were never written has no row: both off.
  [ -n "$DOC_SWITCH_BEFORE" ] || DOC_SWITCH_BEFORE="false,false"
  if [ "$DOC_SWITCH_BEFORE" = "true,true" ]; then
    platform_admin_login "$1"
    pass "$1" "the platform has attachments and documents on already; the scenario leaves that as it is"
    return 0
  fi
  if [ "$ACCEPT_ATTACHMENTS" != "1" ]; then
    echo "NOTE documents the document scenario past doc-parser not run: the platform has attachments or documents off (attachmentsEnabled,attachmentDocumentsEnabled = ${DOC_SWITCH_BEFORE:-unset}) and ACCEPT_ATTACHMENTS is not 1 — it turns them on, for one Turn, only when asked (docs/runbooks/host-accept-s2.md)"
    return 1
  fi
  case "$DOC_SWITCH_BEFORE" in
    true,true | true,false | false,true | false,false) : ;;
    *) fail "$1" "could not read the platform's attachment switches (read '$DOC_SWITCH_BEFORE')" ;;
  esac
  platform_admin_login "$1"
  # Before the call: a call that went through but whose answer was lost is put back too.
  DOC_SWITCHED_ON=1
  doc_switches_set true true
  [ "$DOC_SET_STATUS" = "200" ] || fail "$1" "update_platform_settings(attachmentsEnabled, attachmentDocumentsEnabled true) HTTP $DOC_SET_STATUS"
  [ "$DOC_SET_VALUES" = "true,true" ] || fail "$1" "update_platform_settings answered attachmentsEnabled,attachmentDocumentsEnabled '$DOC_SET_VALUES', expected true,true"
  [ "$(doc_switches)" = "true,true" ] || fail "$1" "the stored settings read '$(doc_switches)' after the call, expected true,true"
  pass "$1" "administrator $ADMIN_USER_ID turned attachments and documents on for this run (ACCEPT_ATTACHMENTS=1; they were $DOC_SWITCH_BEFORE); back as they were once its Turn is answered"
}

# Puts the switches back as they were, when this run turned them on. A failure FAILs <check name>;
# doc_cleanup then tries again.
doc_switch_off() {
  [ "$DOC_SWITCHED_ON" = "1" ] || return 0
  doc_switches_set "${DOC_SWITCH_BEFORE%,*}" "${DOC_SWITCH_BEFORE#*,}"
  [ "$DOC_SET_STATUS" = "200" ] || fail "$1" "putting attachments and documents back to $DOC_SWITCH_BEFORE: update_platform_settings HTTP $DOC_SET_STATUS"
  [ "$(doc_switches)" = "$DOC_SWITCH_BEFORE" ] || fail "$1" "the stored settings read '$(doc_switches)' after putting them back, expected $DOC_SWITCH_BEFORE"
  DOC_SWITCHED_ON=0
  DOC_SWITCH_NOTE="; attachments and documents back to $DOC_SWITCH_BEFORE (this run turned them on)"
}

# The kernel's last probe of the parser, as platform_status lists it: `ok`, `down`, `unknown`, or
# `missing` when it lists none (no parser configured: ATTACHMENT_PARSER_SOCKET unset).
doc_parser_health() {
  out=$(cap "$(admin_cred)" platform_status '{}' "(s => s ? s.status : 'missing')(d.result.health.find((s) => s.service === 'attachment-parser'))")
  [ "$(parse_kv "$out" HTTP_STATUS)" = "200" ] || { printf 'http-%s' "$(parse_kv "$out" HTTP_STATUS)"; return 0; }
  parse_kv "$out" EXTRACTED
}

# What get_attachment_limits says of PDFs for alice — `available`, or the reason they are not.
doc_availability() {
  out=$(cap "$ALICE_KEY" get_attachment_limits '{}' "(c => c ? (c.available ? 'available' : String(c.unavailableReason)) : 'missing')(d.result.categories.find((c) => c.category === 'pdf'))")
  [ "$(parse_kv "$out" HTTP_STATUS)" = "200" ] || { printf 'http-%s' "$(parse_kv "$out" HTTP_STATUS)"; return 0; }
  parse_kv "$out" EXTRACTED
}

# doc_get <expr>: get_attachment of DOC_ID as alice, <expr> evaluated against the parsed body.
doc_get() {
  parse_kv "$(cap "$ALICE_KEY" get_attachment "{\"attachmentId\":\"$DOC_ID\"}" "$1")" EXTRACTED
}

DOC_STATE_EXPR="[d.result.status, d.result.category, d.result.mediaType, d.result.summary ? d.result.summary.pages : 'none'].join(',')"

# doc_read <locator JSON or empty> <nonce>: read_attachment of DOC_ID as alice —
# `<status>,<part>,<end|more>,<p1|->,<p2|->`: the part returned (`whole`, or `<kind> <from>-<to>`),
# whether the file ends there, p1/p2 when the text holds that page's line.
doc_read() {
  locator=""
  [ -z "$1" ] || locator=",\"locator\":$1"
  out=$(cap "$ALICE_KEY" read_attachment "{\"attachmentId\":\"$DOC_ID\"$locator}" "[(l => l.kind === 'whole' ? 'whole' : l.kind + ' ' + l.from + '-' + l.to)(d.result.locator), d.result.next === null ? 'end' : 'more', d.result.text.includes('page one $2') ? 'p1' : '-', d.result.text.includes('page two $2') ? 'p2' : '-'].join(',')")
  printf '%s,%s' "$(parse_kv "$out" HTTP_STATUS)" "$(parse_kv "$out" EXTRACTED)"
}

# The fake path (header).
doc_scenario_step() {
  doc_parser_check doc-parser
  doc_switch_on doc-switch || return 0

  waited=0
  while :; do
    health=$(doc_parser_health)
    [ "$health" != "ok" ] || break
    [ "$waited" -lt 45 ] || break
    sleep 1
    waited=$((waited + 1))
  done
  [ "$health" = "ok" ] || fail "doc-parser-health" "platform_status lists the attachment parser as '$health' after ${waited}s, expected ok (missing: the kernel has no ATTACHMENT_PARSER_SOCKET; down: its probe of /healthz failed — docker compose logs attachment-parser)"
  available=$(doc_availability)
  [ "$available" = "available" ] || fail "doc-parser-health" "with documents on and the parser answering, get_attachment_limits says PDFs are '$available' for alice, expected available"
  pass "doc-parser-health" "the kernel's probe of the parser: ok (within ${waited}s); get_attachment_limits: PDFs available"

  nonce=$(real_token)
  out=$(run_driver new-chat "$ALICE_KEY")
  DOC_CHAT_ID=$(parse_kv "$out" CHAT_ID)
  [ -n "$DOC_CHAT_ID" ] || fail "doc-upload" "new-chat as alice gave no CHAT_ID: $(printf '%s' "$out" | tail -3)"
  out=$(run_driver upload "$ALICE_KEY" "$DOC_CHAT_ID" "accept-s2-doc-$nonce.pdf" "pdf:accept-s2 page one $nonce|accept-s2 page two $nonce")
  DOC_ID=$(parse_kv "$out" ATTACHMENT_ID)
  DOC_SIZE=$(parse_kv "$out" SIZE_BYTES)
  [ "$(parse_kv "$out" HTTP_STATUS)" = "200" ] && [ -n "$DOC_ID" ] \
    || fail "doc-upload" "uploading a two-page PDF as alice: HTTP $(parse_kv "$out" HTTP_STATUS) code '$(parse_kv "$out" ERROR_CODE)' reason '$(parse_kv "$out" ERROR_REASON)'$(parse_kv "$out" ERROR)"
  waited=0
  while :; do
    state=$(doc_get "$DOC_STATE_EXPR")
    case "$state" in processing,* | "") : ;; *) break ;; esac
    [ "$waited" -lt 60 ] || break
    sleep 1
    waited=$((waited + 1))
  done
  [ "$state" = "ready,pdf,application/pdf,2" ] || fail "doc-upload" "attachment $DOC_ID reads '$state' after ${waited}s, expected ready,pdf,application/pdf,2 — error: $(doc_get 'JSON.stringify(d.result.error)')"
  pass "doc-upload" "a two-page PDF ($DOC_SIZE bytes) uploaded into alice's Chat $DOC_CHAT_ID, attachment $DOC_ID read by the parser in ${waited}s: ready, pdf, 2 pages"

  whole=$(doc_read "" "$nonce")
  [ "$whole" = "200,whole,end,p1,p2" ] || fail "doc-read" "read_attachment of $DOC_ID from the start answered '$whole', expected 200,whole,end,p1,p2 (the whole file in one read, both pages' text)"
  second=$(doc_read '{"kind":"pages","from":2,"to":2}' "$nonce")
  [ "$second" = "200,pages 2-2,end,-,p2" ] || fail "doc-read" "read_attachment of $DOC_ID pages 2–2 answered '$second', expected 200,pages 2-2,end,-,p2 (the second page's text alone)"
  pass "doc-read" "alice reads it: from the start the whole file, both pages' text; pages 2–2 the second page's alone"

  out=$(run_driver send-and-wait "$ALICE_KEY" "$DOC_CHAT_ID" "文档验收 $nonce：看一下这个文件。" 120000 "attach=$DOC_ID")
  turn=$(parse_kv "$out" TURN_STATUS)
  [ "$turn" = "completed" ] || fail "doc-to-model" "the message carrying attachment $DOC_ID: Turn $(parse_kv "$out" TURN_ID) is '${turn:-not settled in 120s}', expected completed$(parse_kv "$out" ERROR)"
  carried=$(doc_get "String(d.result.messageId ?? '')")
  [ -n "$carried" ] || fail "doc-to-model" "after the Turn, attachment $DOC_ID names no message that carried it"
  pass "doc-to-model" "the message $carried carrying it: Turn completed"

  facts=$(doc_parser_inspect)
  restarts=${facts##*|}
  [ "$restarts" = "$DOC_PARSER_RESTARTS" ] || fail "doc-parser-steady" "the attachment-parser container restarted while the scenario ran (RestartCount $DOC_PARSER_RESTARTS → '$restarts'): look for container_tainted in docker compose logs attachment-parser; never docker exec into it"
  pids=$(docker stats --no-stream --format '{{.PIDs}}' "$DOC_PARSER_ID" 2>&1)
  case "$pids" in
    '' | *[!0-9]*) fail "doc-parser-steady" "could not read the parser container's pids.current (docker stats printed '$pids')" ;;
  esac
  [ "$pids" -lt "$DOC_PARSER_PIDS_LIMIT" ] || fail "doc-parser-steady" "the parser container holds $pids threads, at its limit $DOC_PARSER_PIDS_LIMIT (pids_limit): a child cannot start"
  pass "doc-parser-steady" "after reading the PDF the parser has not restarted (RestartCount $restarts) and holds $pids of its $DOC_PARSER_PIDS_LIMIT threads (pids.current)"

  if [ "$DOC_SWITCHED_ON" != "1" ]; then
    pass "doc-off" "not checked: documents were on before this run and the scenario does not turn them off"
    return 0
  fi
  doc_switch_off doc-off
  available=$(doc_availability)
  [ "$available" = "turned_off" ] || fail "doc-off" "with attachments and documents back to $DOC_SWITCH_BEFORE, get_attachment_limits says PDFs are '$available', expected turned_off"
  out=$(run_driver upload "$ALICE_KEY" "$DOC_CHAT_ID" "accept-s2-doc-$nonce-b.pdf" "pdf:accept-s2 refused $nonce")
  refused="$(parse_kv "$out" HTTP_STATUS) $(parse_kv "$out" ERROR_CODE) $(parse_kv "$out" ERROR_REASON) $(parse_kv "$out" ATTACHMENT_ID)"
  [ "$refused" = "415 unsupported_type turned_off " ] || fail "doc-off" "a PDF uploaded with documents off answered '$refused', expected '415 unsupported_type turned_off' and no attachment"
  whole=$(doc_read "" "$nonce")
  [ "$whole" = "200,whole,end,p1,p2" ] || fail "doc-off" "with documents off, read_attachment of the ready $DOC_ID answered '$whole', expected 200,whole,end,p1,p2 — a ready file reads without the parser"
  pass "doc-off" "documents off again: PDFs turned_off, the next one refused 415 unsupported_type turned_off, the ready one still reads in full$DOC_SWITCH_NOTE"
}

# Logged, never failed (header). Before admin_agent_cleanup: putting the switches back is the
# administrator's call, and that cleanup demotes it.
doc_cleanup() {
  [ "$DOC_SWITCHED_ON" = "1" ] || return 0
  if [ -n "$ADMIN_SESSION" ]; then
    doc_switches_set "${DOC_SWITCH_BEFORE%,*}" "${DOC_SWITCH_BEFORE#*,}"
    echo "cleanup: update_platform_settings(attachmentsEnabled,attachmentDocumentsEnabled back to $DOC_SWITCH_BEFORE) HTTP ${DOC_SET_STATUS:-none}, now '$DOC_SET_VALUES'"
    if [ "$DOC_SET_STATUS" = "200" ]; then
      DOC_SWITCHED_ON=0
      return 0
    fi
  fi
  echo "cleanup: attachments and documents are still on — this run turned them on (they were $DOC_SWITCH_BEFORE) and could not put them back (no administrator session left, or the call failed); a platform administrator puts them back by hand: docs/runbooks/host-accept-s2.md §6"
}
