# scripts/lib/accept-s2-images.sh — S11 C-005 AT3 (docs/console-backend-followup-design-2026-12-03.md
# §4.7 item 4, §4.16): a picture sent in a chat message reaches the model alongside its prompt, and
# a picture for a model that cannot see one is refused at the upload. Run by scripts/accept_s2.sh:
# on the fake path `image_scenario_step` (first of its scenarios, right after the ops-runner is
# published), with --real `real_image_step` (after the admin agent ticket journey); both cleaned up
# by its cleanup_step (`image_cleanup`). Sourced after accept-s2-admin-agent.sh, whose
# administrator it may share; POSIX sh, same conventions (pass/fail, cap, parse_kv, run_driver, no
# temp file, no jq).
#
# What it proves on the stack as deployed — what the kernel's integration tests
# (application/attachment/*.integration.test.ts, on a real database, with a scripted runtime)
# cannot: the whole path of one picture, browser bytes to model request, through the real
# agent-host and pi.
#   Fake path (`fake/fake-echo-alt` is the fake provider's model marked as taking images,
#   config/llm-providers.fake.example.yaml; `fake/fake-echo`, the workspace's entry model, is not):
#   - with alice's model set to fake-echo-alt, get_attachment_limits lets her upload an image;
#   - into a new Chat of hers, a 64×48 PNG of one colour (the driver's `upload`; only IHDR, IDAT and
#     IEND, so the kernel's copy of what draws it is these very bytes) goes in `processing`, and is
#     `ready` soon after, read as 64×48;
#   - the message that carries it (`send-and-wait … attach=`) has a Turn that completes, the
#     attachment then names that message, and the model's request held it: fake-llm's echo names
#     every image the newest user input gives it, `[images: image/png <n> bytes]`, n the size
#     uploaded — the picture whole, not re-encoded, beside its prompt;
#   - back on the workspace's model (alice's own setting as it was, the entry WorkerDefinition's
#     fake-echo), an image is not available (`model_no_vision`) and the next upload is refused 409
#     `model_no_vision` before anything is stored.
#   It goes first because fake-llm answers a request with a scripted scenario whenever its marker
#   is anywhere in it, and later scenarios put markers in alice's live context (a running Task's
#   input, a goal): the echo this one reads would never come.
#   --real (`real_image_step`, --runs times, only while the model under test is marked as taking
#   images in its provider's settings — get_attachment_limits says so; otherwise one NOTE line): a
#   96×96 picture of one colour (red, green, blue in turn), the question "what colour is it", ok when
#   the reply names that colour. Its REAL line is judged like the others only when it ran.
#
# The switches: attachments and, apart from them, images are off for the whole platform until an
# administrator turns them on (platform settings, attachmentsEnabled, attachmentImagesEnabled). On,
# the scenario runs and leaves them as they are. Off, it runs only with ACCEPT_ATTACHMENTS=1
# (scripts/staging-rehearsal.sh sets it): the run's platform administrator (platform_admin_login,
# shared with the admin agent and scheduled task scenarios) turns them on, and puts them back as
# they were as soon as its last upload is answered — on the fake path a few seconds, one Turn on the
# fake model; with --real, --runs Turns of the real one. image_cleanup puts them back when the
# scenario stops before that. Otherwise nothing here creates anything and one `NOTE images …` line
# says so (a NOTE, not a SKIP: the run still ends in "S2 OK"). On the production host
# ACCEPT_ATTACHMENTS stays unset unless the maintainer agrees on the spot
# (docs/runbooks/host-accept-s2.md): while they are on, every member of every workspace on the host
# can upload files.
#
# Cleanup (image_cleanup, logged, never failed; with --keep too — neither the switches nor alice's
# model are fixtures): alice's AgentProfile model back to what it was when the scenario changed it,
# then the switches back to what they were when this run turned them on; when that fails, one line
# points to the way by hand (docs/runbooks/host-accept-s2.md §6). The Chat and its attachments stay
# in the run's workspace, as every other row there does.

PIC_SWITCH_BEFORE=""
PIC_SWITCHED_ON=0
PIC_SWITCH_NOTE=""
PIC_MODEL_BEFORE=""
PIC_MODEL_SET=0
PIC_SET_STATUS=""
PIC_SET_VALUES=""
PIC_CHAT_ID=""
PIC_ID=""
PIC_SIZE=""

# 1 lets the scenario turn attachments and images on when they are off (header); otherwise a NOTE
# line.
ACCEPT_ATTACHMENTS="${ACCEPT_ATTACHMENTS:-0}"

# The two switches as stored, `<attachmentsEnabled>,<attachmentImagesEnabled>`: `true,true` when
# both are on; `false`, for each one never written, when off.
image_switches() {
  psql_ws "select coalesce((settings->>'attachmentsEnabled')::boolean, false)::text || ',' || coalesce((settings->>'attachmentImagesEnabled')::boolean, false)::text from platform_settings where singleton"
}

# image_switches_set <attachmentsEnabled> <attachmentImagesEnabled>: one update_platform_settings
# as the administrator. Sets PIC_SET_STATUS (its HTTP status) and PIC_SET_VALUES (the two values
# it answered, `a,b`).
image_switches_set() {
  out=$(cap "$(admin_cred)" update_platform_settings "{\"attachmentsEnabled\":$1,\"attachmentImagesEnabled\":$2}" "[d.result.attachmentsEnabled, d.result.attachmentImagesEnabled].join(',')")
  PIC_SET_STATUS=$(parse_kv "$out" HTTP_STATUS)
  PIC_SET_VALUES=$(parse_kv "$out" EXTRACTED)
}

# Returns 1, after its NOTE line, when the scenario does not run (header). <check name> FAILs.
image_switch_on() {
  PIC_SWITCH_BEFORE=$(image_switches)
  # A platform whose settings were never written has no row: both off.
  [ -n "$PIC_SWITCH_BEFORE" ] || PIC_SWITCH_BEFORE="false,false"
  if [ "$PIC_SWITCH_BEFORE" = "true,true" ]; then
    pass "$1" "the platform has attachments and images on already; the scenario leaves that as it is"
    return 0
  fi
  if [ "$ACCEPT_ATTACHMENTS" != "1" ]; then
    echo "NOTE images the image scenario not run: the platform has attachments or images off (attachmentsEnabled,attachmentImagesEnabled = ${PIC_SWITCH_BEFORE:-unset}) and ACCEPT_ATTACHMENTS is not 1 — it turns them on, for one Turn, only when asked (docs/runbooks/host-accept-s2.md)"
    return 1
  fi
  case "$PIC_SWITCH_BEFORE" in
    true,true | true,false | false,true | false,false) : ;;
    *) fail "$1" "could not read the platform's attachment switches (read '$PIC_SWITCH_BEFORE')" ;;
  esac
  platform_admin_login "$1"
  # Before the call: a call that went through but whose answer was lost is put back too.
  PIC_SWITCHED_ON=1
  image_switches_set true true
  [ "$PIC_SET_STATUS" = "200" ] || fail "$1" "update_platform_settings(attachmentsEnabled, attachmentImagesEnabled true) HTTP $PIC_SET_STATUS"
  [ "$PIC_SET_VALUES" = "true,true" ] || fail "$1" "update_platform_settings answered attachmentsEnabled,attachmentImagesEnabled '$PIC_SET_VALUES', expected true,true"
  [ "$(image_switches)" = "true,true" ] || fail "$1" "the stored settings read '$(image_switches)' after the call, expected true,true"
  pass "$1" "administrator $ADMIN_USER_ID turned attachments and images on for this run (ACCEPT_ATTACHMENTS=1; they were $PIC_SWITCH_BEFORE); back as they were once its last upload is answered"
}

# Puts the switches back as they were, when this run turned them on. A failure FAILs <check name>;
# image_cleanup then tries again.
image_switch_off() {
  [ "$PIC_SWITCHED_ON" = "1" ] || return 0
  image_switches_set "${PIC_SWITCH_BEFORE%,*}" "${PIC_SWITCH_BEFORE#*,}"
  [ "$PIC_SET_STATUS" = "200" ] || fail "$1" "putting attachments and images back to $PIC_SWITCH_BEFORE: update_platform_settings HTTP $PIC_SET_STATUS"
  [ "$(image_switches)" = "$PIC_SWITCH_BEFORE" ] || fail "$1" "the stored settings read '$(image_switches)' after putting them back, expected $PIC_SWITCH_BEFORE"
  PIC_SWITCHED_ON=0
  PIC_SWITCH_NOTE="; attachments and images back to $PIC_SWITCH_BEFORE (this run turned them on)"
}

# image_model <check name> <model JSON>: alice's own AgentProfile model (`null` = the workspace's).
# The first call remembers what it was, for image_model_restore and image_cleanup.
image_model() {
  if [ "$PIC_MODEL_SET" != "1" ]; then
    out=$(cap "$ALICE_KEY" get_agent_profile '{}' 'JSON.stringify(d.result.model ?? null)')
    [ "$(parse_kv "$out" HTTP_STATUS)" = "200" ] || fail "$1" "get_agent_profile HTTP $(parse_kv "$out" HTTP_STATUS): $(parse_kv "$out" BODY)"
    PIC_MODEL_BEFORE=$(parse_kv "$out" EXTRACTED)
    [ -n "$PIC_MODEL_BEFORE" ] || fail "$1" "get_agent_profile answered no model field"
    PIC_MODEL_SET=1
  fi
  out=$(cap "$ALICE_KEY" set_agent_profile "{\"model\":$2}" 'JSON.stringify(d.result.model ?? null)')
  [ "$(parse_kv "$out" HTTP_STATUS)" = "200" ] || fail "$1" "set_agent_profile(model $2) HTTP $(parse_kv "$out" HTTP_STATUS): $(parse_kv "$out" BODY)"
  [ "$(parse_kv "$out" EXTRACTED)" = "$2" ] || fail "$1" "set_agent_profile answered model '$(parse_kv "$out" EXTRACTED)', expected $2"
}

image_model_restore() {
  [ "$PIC_MODEL_SET" = "1" ] || return 0
  image_model "$1" "$PIC_MODEL_BEFORE"
  PIC_MODEL_SET=0
}

# image_availability: what get_attachment_limits says of images for alice — `available`, or the
# reason they are not (`model_no_vision`, `turned_off`, …).
image_availability() {
  out=$(cap "$ALICE_KEY" get_attachment_limits '{}' "(c => c ? (c.available ? 'available' : String(c.unavailableReason)) : 'missing')(d.result.categories.find((c) => c.category === 'image'))")
  [ "$(parse_kv "$out" HTTP_STATUS)" = "200" ] || { printf 'http-%s' "$(parse_kv "$out" HTTP_STATUS)"; return 0; }
  parse_kv "$out" EXTRACTED
}

# image_new_chat <check name>: a new Chat of alice's. Sets PIC_CHAT_ID.
image_new_chat() {
  out=$(run_driver new-chat "$ALICE_KEY")
  PIC_CHAT_ID=$(parse_kv "$out" CHAT_ID)
  [ -n "$PIC_CHAT_ID" ] || fail "$1" "new-chat as alice gave no CHAT_ID: $(printf '%s' "$out" | tail -3)"
}

# image_upload <check name> <filename> <content>: alice uploads into PIC_CHAT_ID and it is
# accepted. Sets PIC_ID and PIC_SIZE (the bytes sent).
image_upload() {
  out=$(run_driver upload "$ALICE_KEY" "$PIC_CHAT_ID" "$2" "$3")
  PIC_ID=$(parse_kv "$out" ATTACHMENT_ID)
  PIC_SIZE=$(parse_kv "$out" SIZE_BYTES)
  [ "$(parse_kv "$out" HTTP_STATUS)" = "200" ] && [ -n "$PIC_ID" ] \
    || fail "$1" "uploading $2 ($3) as alice: HTTP $(parse_kv "$out" HTTP_STATUS) code '$(parse_kv "$out" ERROR_CODE)' reason '$(parse_kv "$out" ERROR_REASON)'$(parse_kv "$out" ERROR)"
}

# image_get <expr>: get_attachment of PIC_ID as alice, <expr> evaluated against the parsed body.
image_get() {
  parse_kv "$(cap "$ALICE_KEY" get_attachment "{\"attachmentId\":\"$PIC_ID\"}" "$1")" EXTRACTED
}

PIC_STATE_EXPR="[d.result.status, d.result.category, d.result.mediaType, d.result.summary ? d.result.summary.width + 'x' + d.result.summary.height : 'none'].join(',')"

# image_wait_ready <check name> <width>x<height>: PIC_ID ready within 30 s, an image/png that size.
image_wait_ready() {
  waited=0
  while :; do
    state=$(image_get "$PIC_STATE_EXPR")
    case "$state" in processing,* | "") : ;; *) break ;; esac
    [ "$waited" -lt 30 ] || break
    sleep 1
    waited=$((waited + 1))
  done
  [ "$state" = "ready,image,image/png,$2" ] || fail "$1" "attachment $PIC_ID reads '$state' after ${waited}s, expected ready,image,image/png,$2 — error: $(image_get 'JSON.stringify(d.result.error)')"
}

# The fake path (header).
image_scenario_step() {
  image_switch_on image-switch || return 0
  image_model image-model '"fake/fake-echo-alt"'
  available=$(image_availability)
  [ "$available" = "available" ] || fail "image-model" "with alice's model fake/fake-echo-alt, get_attachment_limits says images are '$available', expected available — is fake-echo-alt marked vision in config/llm-providers.fake.example.yaml, and the kernel on that catalog?"
  pass "image-model" "alice's model set to fake/fake-echo-alt (marked as taking images); get_attachment_limits: images available"

  nonce=$(real_token)
  image_new_chat image-upload
  image_upload image-upload "accept-s2-image-$nonce.png" "png:64x48:3366cc"
  image_wait_ready image-upload 64x48
  pass "image-upload" "a 64x48 PNG ($PIC_SIZE bytes) uploaded into alice's Chat $PIC_CHAT_ID, attachment $PIC_ID ready, read as 64x48"

  out=$(run_driver send-and-wait "$ALICE_KEY" "$PIC_CHAT_ID" "图片验收 $nonce：看一下这张图。" 120000 "attach=$PIC_ID")
  turn=$(parse_kv "$out" TURN_STATUS)
  [ "$turn" = "completed" ] || fail "image-to-model" "the message carrying attachment $PIC_ID: Turn $(parse_kv "$out" TURN_ID) is '${turn:-not settled in 120s}', expected completed$(parse_kv "$out" ERROR)"
  carried=$(image_get "String(d.result.messageId ?? '')")
  [ -n "$carried" ] || fail "image-to-model" "after the Turn, attachment $PIC_ID names no message that carried it"
  reply=$(chat_last_assistant_text "$ALICE_KEY" "$PIC_CHAT_ID")
  case "$reply" in
    *"[images: image/png $PIC_SIZE bytes]"*) : ;;
    *) fail "image-to-model" "fake-llm's reply does not name the picture as given ([images: image/png $PIC_SIZE bytes]): it reads '$(printf '%s' "$reply" | sed -n 's/.*\(\[images: [^]]*\]\).*/\1/p')' (empty: the model's request held no image)" ;;
  esac
  pass "image-to-model" "the message $carried carrying it: Turn completed; the model's request held the picture whole beside its prompt ([images: image/png $PIC_SIZE bytes])"

  image_model_restore image-no-vision
  available=$(image_availability)
  [ "$available" = "model_no_vision" ] || fail "image-no-vision" "with alice's model back to $PIC_MODEL_BEFORE (the workspace's: fake/fake-echo, not marked as taking images), get_attachment_limits says images are '$available', expected model_no_vision"
  out=$(run_driver upload "$ALICE_KEY" "$PIC_CHAT_ID" "accept-s2-image-$nonce-b.png" "png:8x8:cc3333")
  refused="$(parse_kv "$out" HTTP_STATUS) $(parse_kv "$out" ERROR_CODE) $(parse_kv "$out" ATTACHMENT_ID)"
  image_switch_off image-switch
  [ "$refused" = "409 model_no_vision " ] || fail "image-no-vision" "an image uploaded for a model that cannot see one answered '$refused', expected '409 model_no_vision' and no attachment"
  pass "image-no-vision" "alice's model back to $PIC_MODEL_BEFORE: images unavailable (model_no_vision), the next image refused 409 model_no_vision$PIC_SWITCH_NOTE"
}

# One --real run (header): <run index> <colour hex> <colour words, |-separated, lower case>.
real_image_run() {
  image_new_chat real-image
  image_upload real-image "accept-s2-real-$1.png" "png:96x96:$2"
  image_wait_ready real-image 96x96
  out=$(run_driver send-and-wait "$ALICE_KEY" "$PIC_CHAT_ID" "这张图片整体是什么颜色？只用一个中文颜色词回答。" 180000 "attach=$PIC_ID")
  turn=$(parse_kv "$out" TURN_STATUS)
  reply=""
  [ "$turn" = "completed" ] && reply=$(chat_last_assistant_text "$ALICE_KEY" "$PIC_CHAT_ID")
  named=0
  for word in $(printf '%s' "$3" | tr '|' ' '); do
    case "$reply" in *"$word"*) named=1 ;; esac
  done
  ok=0
  [ "$turn" = "completed" ] && [ "$named" -eq 1 ] && ok=1
  tc=$(parse_kv "$out" TOOL_CALLS); te=$(parse_kv "$out" TOOL_ERRORS); tn=$(parse_kv "$out" TOOL_NAMES)
  real_run_line image "$1" "$([ "$ok" -eq 1 ] && echo ok || echo fail)" "turn=${turn:-none} colour=$2 named=$named says_unavailable=$(reply_says_unavailable "$reply") turn_tools=${tc:-0}/${te:-0}[${tn}]"
  real_stat_add image "$ok" "$tc" "$te" 0 0
}

# --real (header).
real_image_step() {
  image_switch_on real-image-switch || return 0
  available=$(image_availability)
  if [ "$available" != "available" ]; then
    image_switch_off real-image-switch
    echo "NOTE images the real image scenario not run: get_attachment_limits says images are '$available' for alice on model=$REAL_MODEL — the model under test is not marked as taking images (vision) in its provider's settings$PIC_SWITCH_NOTE"
    return 0
  fi
  i=1
  while [ "$i" -le "$RUNS" ]; do
    case $((i % 3)) in
      1) real_image_run "$i" ff0000 "红|red" ;;
      2) real_image_run "$i" 00ff00 "绿|green" ;;
      0) real_image_run "$i" 0000ff "蓝|blue" ;;
    esac
    i=$((i + 1))
  done
  image_switch_off real-image-switch
  pass "real-image" "the real image scenario ran $RUNS time(s) on model=$REAL_MODEL (see RUN scenario=image lines)$PIC_SWITCH_NOTE"
}

# Logged, never failed (header). Before admin_agent_cleanup: putting the switches back is the
# administrator's call, and that cleanup demotes it.
image_cleanup() {
  if [ "$PIC_MODEL_SET" = "1" ]; then
    out=$(cap "$ALICE_KEY" set_agent_profile "{\"model\":$PIC_MODEL_BEFORE}" 'JSON.stringify(d.result.model ?? null)')
    echo "cleanup: alice's AgentProfile model back to $PIC_MODEL_BEFORE — set_agent_profile HTTP $(parse_kv "$out" HTTP_STATUS), now $(parse_kv "$out" EXTRACTED)"
    [ "$(parse_kv "$out" HTTP_STATUS)" = "200" ] && PIC_MODEL_SET=0
  fi
  [ "$PIC_SWITCHED_ON" = "1" ] || return 0
  if [ -n "$ADMIN_SESSION" ]; then
    image_switches_set "${PIC_SWITCH_BEFORE%,*}" "${PIC_SWITCH_BEFORE#*,}"
    echo "cleanup: update_platform_settings(attachmentsEnabled,attachmentImagesEnabled back to $PIC_SWITCH_BEFORE) HTTP ${PIC_SET_STATUS:-none}, now '$PIC_SET_VALUES'"
    if [ "$PIC_SET_STATUS" = "200" ]; then
      PIC_SWITCHED_ON=0
      return 0
    fi
  fi
  echo "cleanup: attachments and images are still on — this run turned them on (they were $PIC_SWITCH_BEFORE) and could not put them back (no administrator session left, or the call failed); a platform administrator puts them back by hand: docs/runbooks/host-accept-s2.md §6"
}
