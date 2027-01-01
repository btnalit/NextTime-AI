#!/bin/sh
# staging-rehearsal.sh — rehearse one release apply end to end on a disposable Docker host: put the
# previous release on it the way the production host runs it (published images, the host-init
# scripts, the operator's one-time seeding), then apply the target through release.md §3's only
# entry — the target's own scripts/apply-release.sh, taken with `git show`; S3 → S1 → S2 → S4
# included — and optionally the real-model regression (docs/runbooks/host-accept-real-model.md). It is the cloud stand-in for "apply on the
# host and accept there" ahead of the host apply; it never replaces the host apply itself
# (docs/runbooks/staging-rehearsal.md says what stays host-only).
#
# Runs as root, from the root of a full clone of this repository (history + tags), on a host that
# is thrown away afterwards. .github/workflows/staging.yml is the caller of record (a GitHub-hosted
# runner: real Docker, open egress); it installs gVisor first so host-preflight.sh passes.
#
# Usage:
#   sh scripts/staging-rehearsal.sh --disposable-host --from vA.B.C --to <tag|commit-ish> --work <dir>
#        [--worker-runtime runc|runsc] [--no-seed] [--no-rollback-drill] [--no-verify]
#        [--allow-baseline-failures] [--house-rule]
#        [--real <provider/model> --real-providers <llm-providers.yaml> --real-env <file> [--runs N]
#         [--real-token-budget TOKENS] [--real-extended] [--real-scope regression|journeys|both|documents|thin-prompts|thin-prompts-skill|house-rule|house-rule-skill]]
#
#   --disposable-host   required acknowledgement: this script bootstraps a fresh NEXTTIME_DATA,
#                       starts the whole `nexttime-ai` compose project and leaves it running. It
#                       refuses a host where that project already has containers, and a --work
#                       directory that is not empty — never point it at a host with real data.
#   --from vA.B.C       the release the staging host starts on (what production runs today).
#   --to <ref>          what to apply. A vX.Y.Z tag is applied as itself with `--pull` (published
#                       images, prefetched first; a failed pull stops the apply). Anything
#                       else is resolved to a commit and given a local, never-pushed staging tag
#                       vA.(B+1).0-staging.<sha> — apply-release.sh only takes tags — then built from
#                       source; the tag is deleted again on exit.
#   --work <dir>        empty or missing directory for the checkout (<dir>/NextTime-AI — the compose
#                       project name is the directory name, so it matches the production host), the
#                       data root (<dir>/data) and every log (<dir>/logs).
#   --worker-runtime    WORKER_RUNTIME for the entry/worker containers. Default: what
#                       host-preflight.sh reports (runsc when its run test passes).
#   --no-seed           skip running the --from release's own S3/S1/S2/S4 before the apply. Seeding
#                       is what gives the migrations under test non-empty tables to run against, and
#                       proves the staging host itself is healthy (a --from baseline failure stops
#                       the rehearsal unless --allow-baseline-failures).
#   --no-rollback-drill skip step 14: after everything above passed, roll the host back to --from
#                       the way release.md §5 says (the --from release's own apply-release.sh,
#                       --prefetch then --pull — code only), report whether --from's acceptance
#                       passes on the new schema with the data the apply left (evidence for
#                       release.md §6, not a gate), then restore the target apply's pre-upgrade dump
#                       over the live database with --from's scripts/restore.sh and run --from's S1
#                       on it (a gate: the recovery point an operator falls back on must work).
#   --no-verify         pass --no-verify to the --from release's pull-images.sh (skip the cosign
#                       check — only where the sigstore endpoints are unreachable; say so).
#   --house-rule        before anything is installed, plant the three stopped containers of the house
#                       rule (scripts/lib/accept-s2-house-rule.sh), two of them made to look long
#                       stopped: Docker is stopped and its records of them edited. The target's S2
#                       then runs the scenario of that name, on the fake provider. Implied by the
#                       --real-scope of the same name.
#   --real ...          after a clean apply, add a real provider the way an administrator does in
#                       the console (admin login, llm-admin token, create provider + set key at
#                       /api/llm-admin/*, llm-proxy rewrites models.json; --real-providers is a
#                       llm-providers.yaml used only as the input format, keys from --real-env), run
#                       the console's provider test on the model, and
#                       run accept_s2.sh/accept_s3.sh --real <provider/model> --runs N (default 3).
#                       Costs real tokens; the kernel's own per-workspace daily cap
#                       LLM_DAILY_TOKEN_BUDGET is set to --real-token-budget (default 8000000) first,
#                       so a runaway scenario is refused by the platform, not by luck. The model id and provider names are never printed by
#                       this script; the accept scripts do print the model id — callers scrub logs
#                       before publishing them (staging.yml does). --real-extended adds
#                       accept_s2.sh --extended (its further agent scenarios, about 3x the spend).
#                       --real-scope journeys runs accept_s2.sh --journeys instead of those two
#                       suites — the read-only journeys followed to the requester's word
#                       (scripts/lib/accept-s2-real-journeys.sh); both runs all three.
#                       documents runs only the questions about a PDF sent in a chat
#                       (accept_s2.sh --documents, scripts/lib/accept-s2-documents.sh).
#                       thin-prompts runs only the skill screen (scripts/lib/accept-s2-skill-screen.sh):
#                       patrol, images and logs from deploy/accept-s2/skill-screen/, --runs times, each
#                       round a new workspace; thin-prompts-skill is the same with the extended Skill.
#                       house-rule and house-rule-skill are the patrol alone, in the world above: each
#                       round a new workspace and a new mark, the Skill of the second told the rule.
#
# A target that ships another pi than --from also gets its runtime image alone taken back to the
# old pi, S1 run on it, and forward again (step 11b, docs/runbooks/pi-upgrade.md §7) — no flag.
#
# Output follows apply-release.sh: one "STEP <name> …" line per step, "FAIL <name>" on a stop, and
# a last line "RESULT ok" or "RESULT failed-at=<step>" / "RESULT acceptance-failures=<n>" /
# "RESULT rollback-restore-failed" (step 14's restore or its S1) /
# "RESULT degraded=<step>[,…]" (apply-release.sh's, passed on) / "RESULT real-model-failures=<n>".
# Exit status 0 only for "RESULT ok".
#
# What it does NOT reproduce (and why, see the runbook): the production database's own data, the
# RagFlow upstream (gatekeeper-ragflow is moved to an unused compose profile by the staging overlay,
# so S4 covers the docker gate only), the LAN/RouterOS side, and a long-running host (restarts,
# the nightly backup schedule, other services sharing the host).
set -u

die() { echo "staging-rehearsal: $*" >&2; exit 2; }

disposable=0 FROM= TO= WORK= RUNTIME= seed=1 rollback_drill=1 verify_flag= allow_baseline=0 house_rule=0
REAL_MODEL= REAL_PROVIDERS= REAL_ENV= RUNS=3 BUDGET=8000000 REAL_EXTENDED= REAL_SCOPE=regression
while [ "$#" -gt 0 ]; do
  case "$1" in
    --disposable-host) disposable=1 ;;
    --from) FROM=${2:-}; shift ;;
    --to) TO=${2:-}; shift ;;
    --work) WORK=${2:-}; shift ;;
    --worker-runtime) RUNTIME=${2:-}; shift ;;
    --no-seed) seed=0 ;;
    --house-rule) house_rule=1 ;;
    --no-rollback-drill) rollback_drill=0 ;;
    --no-verify) verify_flag=--no-verify ;;
    --allow-baseline-failures) allow_baseline=1 ;;
    --real) REAL_MODEL=${2:-}; shift ;;
    --real-providers) REAL_PROVIDERS=${2:-}; shift ;;
    --real-env) REAL_ENV=${2:-}; shift ;;
    --runs) RUNS=${2:-}; shift ;;
    --real-token-budget) BUDGET=${2:-}; shift ;;
    --real-extended) REAL_EXTENDED=--extended ;;
    --real-scope) REAL_SCOPE=${2:-}; shift ;;
    *) die "unknown argument '$1' (see this script's header comment)" ;;
  esac
  shift
done

[ "$disposable" -eq 1 ] || die "refusing to run without --disposable-host (this script takes over the host's Docker; see the header comment)"
# The target's accept_s2 runs its service-interrupting goal scenarios (S12's row lock, S2's two
# kernel kills and worker-supervisor restart) only with ACCEPT_DISRUPTIVE=1. This host is
# disposable, so they run here; the production host leaves it off unless victor agrees in the window
# (docs/runbooks/host-accept-s2.md). It reaches accept_s2 through the target's apply-release.sh.
export ACCEPT_DISRUPTIVE="${ACCEPT_DISRUPTIVE:-1}"
# GO19a: S17 then leaves one goal waiting for a person's answer at a checkpoint, for the apply and
# the rollback drill to run over (checkpoints_waiting / checkpoints_kept), and two more for the
# rollback drill: S18 (RS2) one paused before its first step (goals_held / goals_kept_held), S19
# (OC-1) one whose step waits on a check still to be made (readings_waiting / readings_kept). A
# host that stays leaves it off: there S17 cancels its goal and S18 and S19 leave none.
export ACCEPT_LEAVE_CHECKPOINT="${ACCEPT_LEAVE_CHECKPOINT:-1}"
# S11 AA4d (AA4 plan F9): the target's accept_s2 runs its admin agent scenario — real pi in the
# admin container proposing once — only while the kernel has ADMIN_AGENT_ENABLED on, and with this
# set a switch left off is a FAIL, not a NOTE. The switch itself goes into this throwaway host's
# secrets/kernel.env right before the apply (step 10): a --from release older than new installs'
# admin-agent-on default wrote a kernel.env without it, as an upgraded host has. A --from release
# with that default already wrote ADMIN_AGENT_ENABLED=1 in step 3; the append repeats the same value.
export ACCEPT_REQUIRE_ADMIN_AGENT="${ACCEPT_REQUIRE_ADMIN_AGENT:-1}"
# S11 C-006 TR3: the target's accept_s2 runs its scheduled task scenario while the platform has
# scheduled tasks on, or with this set — it then turns them on and off again once its run has
# started, about a minute (scripts/lib/accept-s2-triggers.sh). A fresh platform has them off;
# this host is disposable, so the scenario runs here. A target release without that scenario
# ignores it.
export ACCEPT_TRIGGERS="${ACCEPT_TRIGGERS:-1}"
# S11 C-005 AT3: likewise the image scenario, while the platform has attachments and images on, or
# with this set — it then turns them on and puts them back once its last upload is answered
# (scripts/lib/accept-s2-images.sh). A fresh platform has them off; this host is disposable. A
# target release without that scenario ignores it. C-005 AT4e: the document scenario takes the
# same flag for attachments and documents, after a read-only check of the attachment-parser
# container (scripts/lib/accept-s2-documents.sh) — what the parser design's upgrade rehearsal asks
# of a staging run (docs/attachment-parser-design-2026-12-11.md §11).
export ACCEPT_ATTACHMENTS="${ACCEPT_ATTACHMENTS:-1}"
# Likewise the compaction scenario (scripts/lib/accept-s2-compaction.sh), which lowers the provider's
# compaction line for some minutes: nobody else talks to this host's agents.
export ACCEPT_COMPACTION="${ACCEPT_COMPACTION:-1}"
# The target's accept_s2 plants containers for its journey scenarios (scripts/lib/
# accept-s2-journeys.sh) only with this set: six throwaway ones, some unhealthy or failed on
# purpose. A target release without those scenarios ignores it.
export ACCEPT_JOURNEYS="${ACCEPT_JOURNEYS:-1}"
# ... and a real-model journey the check did not pass leaves what it compared in its log (TEXT
# lines). Here only: this host holds planted containers and no one's data, and the workflow scrubs
# the logs before it uploads them (scripts/scrub-logs.mjs). Anywhere else the output is a real host's.
export JOURNEY_SHOW_TEXT=1
[ -n "$FROM" ] && [ -n "$TO" ] && [ -n "$WORK" ] || die "--from, --to and --work are required"
[ "$(id -u)" -eq 0 ] || die "run as root (the host-init scripts chown the data root to the container uid)"
[ -f docker-compose.yml ] && [ -f scripts/apply-release.sh ] || die "run from the repository root"
case "$FROM" in v[0-9]*.[0-9]*.[0-9]*) ;; *) die "--from must be a release tag vX.Y.Z, got '$FROM'" ;; esac
case "$RUNTIME" in ''|runc|runsc) ;; *) die "--worker-runtime must be runc or runsc" ;; esac
case "$REAL_SCOPE" in regression|journeys|both|documents|thin-prompts|thin-prompts-skill) ;; house-rule|house-rule-skill) house_rule=1 ;; *) die "--real-scope must be regression, journeys, both, documents, thin-prompts, thin-prompts-skill, house-rule or house-rule-skill" ;; esac
case "$REAL_EXTENDED:$REAL_SCOPE" in :* | *:regression | *:both) ;; *) die "--real-extended adds to the regression scenarios; with --real-scope $REAL_SCOPE they do not run" ;; esac
case "$RUNS" in ''|*[!0-9]*) die "--runs must be a positive integer" ;; esac
# 0 would switch the kernel's budget off entirely (LLM_DAILY_TOKEN_BUDGET <= 0 means none).
case "$BUDGET" in ''|*[!0-9]*|0*) die "--real-token-budget must be a positive integer (0 means no budget to the kernel)" ;; esac
# Same ceiling as staging.yml's plan job: per acceptance workspace per UTC day.
[ "${#BUDGET}" -le 7 ] || [ "$BUDGET" = 10000000 ] || die "--real-token-budget must be at most 10000000"
if [ -n "$REAL_MODEL$REAL_PROVIDERS$REAL_ENV" ]; then
  [ -n "$REAL_MODEL" ] && [ -f "$REAL_PROVIDERS" ] && [ -f "$REAL_ENV" ] ||
    die "--real needs all of --real <provider/model>, --real-providers <file> and --real-env <file>"
  # pi resolves `--model <provider>/<id>`; a stray CR or space (a secret pasted with one) would
  # reach pi verbatim. The value itself is never printed.
  case "$REAL_MODEL" in
    *[[:space:][:cntrl:]]*) die "--real contains whitespace or a control character (value not shown)" ;;
    ?*/?*) ;;
    *) die "--real must be <provider>/<model id> (value not shown)" ;;
  esac
fi
REPO=$(pwd -P)
# shellcheck source=scripts/lib/rollback-orphans.sh
. "$REPO/scripts/lib/rollback-orphans.sh" || die "cannot read scripts/lib/rollback-orphans.sh"
# shellcheck source=scripts/lib/rollback-goals.sh
. "$REPO/scripts/lib/rollback-goals.sh" || die "cannot read scripts/lib/rollback-goals.sh"
git rev-parse -q --verify "refs/tags/$FROM" >/dev/null || die "tag $FROM not found in this clone (fetch tags first)"
if [ -d "$WORK" ] && [ -n "$(ls -A "$WORK" 2>/dev/null)" ]; then
  die "--work $WORK is not empty"
fi
if [ -n "$(docker ps -aq --filter label=com.docker.compose.project=nexttime-ai 2>/dev/null)" ]; then
  die "this host already has nexttime-ai containers — not a disposable host"
fi

CODE="$WORK/NextTime-AI"
D="$WORK/data"
LOGS="$WORK/logs"
mkdir -p "$LOGS" || die "cannot create $LOGS"
# What each real-model journey's check was given, with the planted credentials masked, for
# scripts/journey-replay.mjs; it goes the way of the logs.
export JOURNEY_ARCHIVE_DIR="$LOGS/journey-inputs"

# --real: one file per provider key, named by its api_key_env — only staged here (0700 dir, 0600
# files) until real-setup sends each to the console's set-key endpoint and deletes it. Checked here, before anything
# is installed, so a malformed --real-env fails in seconds rather than after the apply. The env file
# holds NAME=value lines (`export `, quotes and a trailing ` # comment` allowed), or — when the yaml names exactly one
# api_key_env — just the key itself. Only counts are ever printed, never names or values.
REAL_KEYS="$WORK/real-keys"
if [ -n "$REAL_MODEL" ]; then
  mkdir -m 700 "$REAL_KEYS" || die "cannot create $REAL_KEYS"
  key_names=$(sed -n "s/^[[:space:]]*api_key_env:[[:space:]]*[\"']\{0,1\}\([A-Za-z_][A-Za-z0-9_]*\).*/\1/p" "$REAL_PROVIDERS" | sort -u | tr '\n' ' ')
  env_shape=$(umask 077; awk -v dir="$REAL_KEYS" -v names="$key_names" -v q="'" -v qq='"' '
    function unquote(v) {
      if (length(v) >= 2 && (substr(v, 1, 1) == q || substr(v, 1, 1) == qq) && substr(v, length(v), 1) == substr(v, 1, 1))
        v = substr(v, 2, length(v) - 2)
      return v
    }
    function put(name, v,  f) { v = unquote(v); if (v == "") return; f = dir "/" name; printf "%s", v > f; close(f) }
    BEGIN { n = split(names, list, " ") }
    { sub(/\r$/, ""); sub(/[ \t]+#.*$/, ""); sub(/^[ \t]+/, ""); sub(/[ \t]+$/, "") }
    $0 == "" || $0 ~ /^#/ { next }
    { lines++; last = $0 }
    match($0, /^(export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*=/) {
      kv++; name = substr($0, 1, RLENGTH - 1); sub(/^export[ \t]+/, "", name)
      put(name, substr($0, RLENGTH + 1))
    }
    END { if (kv == 0 && lines == 1 && n == 1 && last !~ /[ \t]/ && last !~ /^[A-Za-z_][A-Za-z0-9_]*:/) put(list[1], last); printf "lines=%d name=value=%d", lines, kv }
  ' "$REAL_ENV") || die "--real-env: cannot read it"
  n_names=0 missing=0
  for k in $key_names; do
    n_names=$((n_names + 1))
    [ -s "$REAL_KEYS/$k" ] || missing=$((missing + 1))
  done
  [ "$n_names" -gt 0 ] || { rm -rf "$REAL_KEYS"; die "--real-providers names no api_key_env"; }
  [ "$missing" -eq 0 ] || { rm -rf "$REAL_KEYS"
    die "--real-env ($env_shape) lacks $missing of the $n_names api_key_env name(s) in --real-providers — give NAME=value per name (or just the key when there is exactly one)"; }
fi

STEP_T0=$(date +%s)
step() { echo "STEP $* ($(( $(date +%s) - STEP_T0 ))s)"; }
fail() { echo "FAIL $1${2:+ — $2}"; echo "RESULT failed-at=$1"; exit 1; }

# A staging tag this run created in $REPO is removed again however the run ends.
CREATED_TAG=
# So are the staged real-model keys and the console admin's working files, if the run stops before
# real-setup removes them itself.
cleanup() {
  [ -n "$CREATED_TAG" ] && git -C "$REPO" tag -d "$CREATED_TAG" >/dev/null 2>&1
  rm -rf "$WORK/real-keys" "$WORK/console-admin"
}
trap cleanup EXIT

# The staging checkout's origin must be this repository on GitHub, exactly like the production
# checkout: pull-images.sh derives the registry AND the cosign signer identity from it.
ORIGIN_URL=$(git config --get remote.origin.url 2>/dev/null)
case "$ORIGIN_URL" in *github.com[:/]*) ;; *) die "this clone's origin ('$ORIGIN_URL') is not a GitHub URL — pull-images.sh needs it to verify signatures" ;; esac

# --to: a release tag is applied as itself (published images); anything else gets a staging tag.
pull_flag=
if printf '%s\n' "$TO" | grep -qE '^v[0-9]+\.[0-9]+\.[0-9]+$' && git rev-parse -q --verify "refs/tags/$TO" >/dev/null; then
  TO_TAG=$TO
  pull_flag=--pull
else
  to_sha=$(git rev-parse -q --verify "$TO^{commit}") || die "--to '$TO' does not resolve to a commit"
  minor=$(printf '%s' "$FROM" | cut -d. -f2)
  TO_TAG="$(printf '%s' "$FROM" | cut -d. -f1).$((minor + 1)).0-staging.$(git rev-parse --short "$to_sha")"
  git rev-parse -q --verify "refs/tags/$TO_TAG" >/dev/null && die "tag $TO_TAG already exists"
  git tag "$TO_TAG" "$to_sha" || die "could not create the local staging tag $TO_TAG"
  CREATED_TAG=$TO_TAG
fi
echo "STEP start from=$FROM to=$TO_TAG ($(git rev-parse --short "$TO_TAG^{commit}")) images-to=${pull_flag:-build} seed=$seed rollback-drill=$rollback_drill work=$WORK"

# 1. preflight — this (target) version's host-preflight.sh. On a kernel without IPv6 also: do both
#    releases' docker socket proxies start there? One whose docker-compose.yml does not set
#    DISABLE_IPV6 binds [::]:2375 and exits (legacy 1219).
if [ ! -d /proc/sys/net/ipv6 ]; then
  for v in "$FROM" "$TO_TAG"; do
    git show "$v:docker-compose.yml" | grep -q 'DISABLE_IPV6: "1"' ||
      fail preflight "the host kernel has IPv6 disabled and $v's docker-socket-proxy binds [::]:2375, so it cannot start here — rehearse between releases that set DISABLE_IPV6, or on a host with IPv6"
  done
fi
NEXTTIME_DATA="$D" sh scripts/host-preflight.sh >"$LOGS/preflight.log" 2>&1 </dev/null
pf_rc=$?
sed 's/^/STEP preflight /' "$LOGS/preflight.log" | grep -E 'FAIL|WARN|WORKER_RUNTIME|SUMMARY'
[ "$pf_rc" -eq 0 ] || fail preflight "see $LOGS/preflight.log"
[ -n "$RUNTIME" ] || RUNTIME=$(sed -n 's/^WORKER_RUNTIME=//p' "$LOGS/preflight.log" | tail -n 1)
[ -n "$RUNTIME" ] || RUNTIME=runc
step "preflight ok worker-runtime=$RUNTIME"

# 1b. the house rule's containers, while there is nothing else on this Docker: it is stopped for them.
if [ "$house_rule" -eq 1 ]; then
  # shellcheck source=scripts/lib/accept-s2-journeys.sh
  . "$REPO/scripts/lib/accept-s2-journeys.sh"
  # shellcheck source=scripts/lib/accept-s2-house-rule.sh
  . "$REPO/scripts/lib/accept-s2-house-rule.sh"
  house_rule_plant
  export ACCEPT_HOUSE_RULE=1
  step "house-rule planted $HOUSE_STATES"
fi

# 2. checkout — cloned from this clone (so a local staging tag comes along), then origin pointed at
#    GitHub like the production checkout. apply-release.sh's `git fetch origin --tags` never deletes
#    a local tag, so the staging tag survives it.
git clone -q "$REPO" "$CODE" && git -C "$CODE" remote set-url origin "$ORIGIN_URL" &&
  git -C "$CODE" checkout -q "$FROM" || fail checkout
cd "$CODE" || fail checkout
step "checkout $(git describe --tags --always HEAD)"

# 3. host init with the --from release's own scripts (docs/runbooks/README.md ① order, the same
#    calls scripts/drill-install.sh makes over SSH).
export NEXTTIME_DATA="$D"
for s in host-bootstrap host-env-init host-llm-proxy-init gen-handle-keys derive-internal-tokens; do
  [ -f "scripts/$s.sh" ] || continue
  sh "scripts/$s.sh" >>"$LOGS/host-init.log" 2>&1 </dev/null || fail "host-init" "scripts/$s.sh — see $LOGS/host-init.log"
done
step "host-init ok"

# 4. .env + staging overlay. The overlay lives in the data root (not the checkout), so it applies
#    to every release this checkout moves between, and only does what the header comment says.
mkdir -p "$D/staging"
cat >"$D/staging/docker-compose.staging.yml" <<'EOF'
# Written by scripts/staging-rehearsal.sh — the staging host has no RagFlow upstream, so the RagFlow
# gate stays out of `docker compose up` / `build` (it would restart-loop on RAGFLOW_BASE_URL).
services:
  gatekeeper-ragflow:
    profiles: ["staging-needs-ragflow"]
EOF
cat >.env <<EOF
NEXTTIME_DATA=$D
KERNEL_BIND_ADDR=127.0.0.1
KERNEL_PUBLIC_URL=https://127.0.0.1:8443
NEXTTIME_SUBNET_CONTROL=203.0.113.0/24
NEXTTIME_SUBNET_WORKERS=203.0.114.0/24
WORKER_RUNTIME=$RUNTIME
TZ=UTC
BACKUP_TIME=03:30
BACKUP_RETENTION=7
COMPOSE_FILE=docker-compose.yml:$D/staging/docker-compose.staging.yml
EOF
git check-ignore -q .env || fail env ".env is not git-ignored in $FROM"
docker compose config -q </dev/null || fail env "docker compose config"
step "env ok"

# 5. images: the --from release's published images (what production runs), plus the acceptance
#    fixtures, which are never published and are built on the host there too.
sh scripts/pull-images.sh $verify_flag "$FROM" >"$LOGS/pull-$FROM.log" 2>&1 </dev/null || fail images "pull-images.sh $FROM — see $LOGS/pull-$FROM.log"
step "images pulled $FROM"

# 5b. the TARGET's pull-images.sh --prefetch against the images just installed (legacy 137): the
#     path a pre-window prefetch and then the apply's own pull take — every image already present
#     is verified again, not pulled again, and must carry $FROM's own commit as its revision label.
#     Run on every rehearsal, a source-built target included, since only $FROM's images are
#     published. Services: those both versions publish.
pull_target="$WORK/pull-images-$TO_TAG.sh"
if git show "$TO_TAG:scripts/pull-images.sh" >"$pull_target" 2>/dev/null && grep -q -- '--prefetch' "$pull_target"; then
  from_services=$(sed -n 's/^ALL_SERVICES="\(.*\)"$/\1/p' scripts/pull-images.sh)
  to_services=$(sed -n 's/^ALL_SERVICES="\(.*\)"$/\1/p' "$pull_target")
  probe_services=
  for s in $from_services; do
    case " $to_services " in *" $s "*) probe_services="$probe_services $s" ;; esac
  done
  sh "$pull_target" $verify_flag --prefetch "$FROM" $probe_services >"$LOGS/prefetch-probe-$FROM.log" 2>&1 </dev/null ||
    fail prefetch-probe "$TO_TAG:scripts/pull-images.sh --prefetch $FROM — see $LOGS/prefetch-probe-$FROM.log"
  probed=$(printf '%s\n' $probe_services | grep -c .)
  present=$(grep -c ' present, not pulled again$' "$LOGS/prefetch-probe-$FROM.log")
  [ "$present" -eq "$probed" ] ||
    fail prefetch-probe "$present of $probed installed images were reused, the rest pulled again — see $LOGS/prefetch-probe-$FROM.log"
  step "prefetch-probe ok $TO_TAG:scripts/pull-images.sh --prefetch $FROM: $present/$probed present, verified, revision = $FROM"
fi

# 6. database
docker compose up -d --wait postgres </dev/null >>"$LOGS/stack.log" 2>&1 || fail postgres
docker compose exec -T postgres sh -c 'psql -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "create extension if not exists vector"' </dev/null || fail postgres "create extension vector"
docker compose run --rm --no-deps -T kernel node dist/cli/migrate.js </dev/null >"$LOGS/migrate-$FROM.log" 2>&1 || fail migrate "see $LOGS/migrate-$FROM.log"
step "migrate ok ($(grep -c '\.sql' "$LOGS/migrate-$FROM.log") files)"

# 7. the operator's one-time state on a production host: a working workspace with the ops-assets
#    domain pack (docs/runbooks/host-collector.md §1) and the collector's service Handle (§2) —
#    without that Handle file the collector service cannot even be created.
out=$(docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js create-workspace --name staging --owner owner </dev/null 2>&1)
WS=$(printf '%s\n' "$out" | sed -n 's/^workspace created: //p')
OWNER=$(printf '%s\n' "$out" | sed -n 's/^owner principal: *//p')
[ -n "$WS" ] && [ -n "$OWNER" ] || fail seed-workspace "$(printf '%s' "$out" | tail -n 5)"
# The operator drops the pack into config/ontology/ first (docs/runbooks/add-domain-pack.md) —
# seed-domain-pack and accept_s3.sh's own seed step both read it from there, not from the image.
for f in ops-assets-v1.yaml ops-assets-v2.yaml; do
  [ -f "ontology/$f" ] || continue
  install -m 644 "ontology/$f" "$D/config/ontology/$f" || fail seed-domain-pack "copy $f into config/ontology"
  docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js seed-domain-pack \
    --workspace "$WS" --principal "$OWNER" --pack-name ops-assets --file-name "$f" </dev/null >>"$LOGS/seed.log" 2>&1 ||
    fail seed-domain-pack "$f — see $LOGS/seed.log"
done
tok="$D/secrets/collector-host-inventory.token"
docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js issue-service-handle --workspace "$WS" \
  --name host-inventory --scope register_source,submit_observations,observe_operation </dev/null 2>>"$LOGS/seed.log" |
  tail -n 1 >"$tok"
[ -s "$tok" ] || fail seed-collector-handle "see $LOGS/seed.log"
chgrp 10001 "$tok" && chmod 640 "$tok" || fail seed-collector-handle "permissions on $tok"
# worker-supervisor (uid 10001) registers each entry container's IP here; host-env-init.sh creates it
# root-owned, so without this every worker egress is denied as unknown-source
# (docs/runbooks/host-worker-runtime.md §4).
chown 10001:10001 "$D/config/egress-sources.json" || fail seed-egress-map "chown config/egress-sources.json"
step "seed-operator-state ok workspace=$WS"

# 8. up, then the administrator's catalog decision production has made: the docker gate instance
#    enabled (the same discovered → enabled SQL accept_s2.sh uses for its own admin step).
docker compose up -d --no-build </dev/null >>"$LOGS/stack.log" 2>&1 || fail up "see $LOGS/stack.log"
code=
for _ in $(seq 1 45); do
  code=$(curl -sk -o /dev/null -w '%{http_code}' https://127.0.0.1:8443/api/health || true)
  [ "$code" = 200 ] && break
  sleep 2
done
[ "$code" = 200 ] || { docker compose ps -a >>"$LOGS/stack.log" 2>&1; fail up "caddy /api/health=$code"; }
psql_q() { docker compose exec -T postgres sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -Atc \"$1\"" </dev/null; }
gate=
for _ in $(seq 1 30); do
  gate=$(psql_q "select status from gate_instances where gate_id='gatekeeper-docker'" 2>/dev/null)
  [ -n "$gate" ] && break
  sleep 2
done
[ -n "$gate" ] || fail up "gatekeeper-docker never announced itself (no gate_instances row)"
psql_q "update gate_instances set status='enabled', updated_at=now() where gate_id='gatekeeper-docker' and status='discovered'" >/dev/null
step "up ok services=$(docker compose ps --services --status running </dev/null | wc -l) docker-gate=$(psql_q "select status from gate_instances where gate_id='gatekeeper-docker'")"

# Run one acceptance suite of the checked-out release; prints its summary line, returns non-zero on
# any failure (exit status or a FAIL line) — the same rule apply-release.sh step 7 counts.
accept() {
  log="$LOGS/$1.log"; shift
  sh "$@" >"$log" 2>&1 </dev/null
  rc=$?
  nfail=$(grep -c '^FAIL' "$log")
  step "$(basename "$log" .log) exit=$rc pass=$(grep -c '^PASS' "$log") fail=$nfail"
  grep -E '^FAIL|^REAL |^S[1-4] (OK|NOTE)' "$log" | sort -u | head -n 40 | sed 's/^/STEP   /'
  # Real-model runs that missed: their RUN line carries only outcomes, counts and tool names (the
  # scripts' own contract: no secrets, no reply text), so a partial ok=x/N is diagnosable from the
  # job log; the full per-run log is in the uploaded artifact.
  # A journey's RUN and CHECK lines are printed whatever the outcome: the check's answer beside the
  # review's score is the result. So are `reask`'s (not_exercised is neither a pass nor a failure), `next_turn`'s and `compaction`'s.
  grep -E '^RUN .* outcome=fail|^(RUN|CHECK) scenario=journey_|^RUN scenario=(reask|next_turn|compaction|admin_goal|doc_[a-z]+) ' "$log" | head -n 60 | sed 's/^/STEP   /'
  # accept_s2's real-smoke diagnostics (the dead entry container's state and output, redacted).
  grep '^DIAG ' "$log" | head -n 90 | sed 's/^/STEP   /'
  [ "$rc" -eq 0 ] && [ "$nfail" -eq 0 ]
}

# 9. baseline: the --from release's own acceptance, in apply-release.sh's order. Fills the tables
#    the migrations under test then run over, and proves this host can pass what production passed.
if [ "$seed" -eq 1 ]; then
  # The frontend the --from release's fixtures name in their `# syntax=` line (Docker Hub's
  # docker/dockerfile:1.7 before #531, its GHCR copy after).
  for fe in $(sed -n '1s/^# syntax=//p' deploy/accept-s2/*/Dockerfile deploy/fake-llm/Dockerfile | sort -u); do
    for i in 1 2 3; do docker pull -q "$fe" >/dev/null 2>&1 && break; sleep 10; done
  done
  base_fail=0
  for s in 3 1 2 4; do
    [ -f "scripts/accept_s$s.sh" ] || continue
    # One retry, reported: a released version's own races cannot be fixed in that version, and the
    # baseline only has to prove the host is equivalent (e.g. accept_s1 chat-bob reading history
    # before the agent-host runtime's assistant-message insert commits). The apply phase's suites
    # (apply-release.sh) are never retried.
    accept "baseline-$FROM-s$s" "scripts/accept_s$s.sh" ||
      { step "baseline-$FROM-s$s RETRY once — first attempt kept as baseline-$FROM-s$s-try1.log"
        mv "$LOGS/baseline-$FROM-s$s.log" "$LOGS/baseline-$FROM-s$s-try1.log"
        accept "baseline-$FROM-s$s" "scripts/accept_s$s.sh"; } ||
      base_fail=$((base_fail + 1))
  done
  docker compose --profile test stop fake-llm </dev/null >/dev/null 2>&1
  if [ "$base_fail" -gt 0 ] && [ "$allow_baseline" -eq 0 ]; then
    fail baseline "$base_fail suite(s) of $FROM failed on this host before any upgrade — the staging host is not equivalent; see $LOGS/baseline-*.log"
  fi
  step "baseline done failures=$base_fail"
fi

# The checkpoints --from's acceptance left waiting: the upgrade runs over them.
base_checkpoints=$(checkpoints_waiting "$LOGS/stack.log") || fail checkpoints "cannot list the checkpoints $FROM's acceptance left; see $LOGS/stack.log"

# 10. the apply itself, through docs/runbooks/release.md §3's only entry: the TARGET's own
#     apply-release.sh, copied out with `git show` (the checkout still sits on --from, whose copy
#     would run the old flow and skip every step the target added), run from the checkout root.
apply_script="$WORK/apply-release-$TO_TAG.sh"
git show "$TO_TAG:scripts/apply-release.sh" >"$apply_script" || fail apply "git show $TO_TAG:scripts/apply-release.sh"
# The admin agent switch, for the target only: written after the --from baseline, so the kernel
# the apply recreates is the first to read it (a release before S11 AA1 ignores it anyway).
if [ "$ACCEPT_REQUIRE_ADMIN_AGENT" = "1" ] && git show "$TO_TAG:scripts/lib/accept-s2-admin-agent.sh" >/dev/null 2>&1; then
  printf "\nADMIN_AGENT_ENABLED=1\n" >>"$D/secrets/kernel.env" || fail apply "ADMIN_AGENT_ENABLED in secrets/kernel.env"
  step "admin agent switched on in secrets/kernel.env for $TO_TAG's acceptance"
fi
# The docker gate's Operations in effect now, --from's: the rollback drill (step 14) puts them back.
gate_operations="$WORK/docker-gate-operations.json"
psql_q "select operations from gate_instances where gate_id='gatekeeper-docker'" >"$gate_operations" 2>>"$LOGS/stack.log"
step "apply via $TO_TAG:scripts/apply-release.sh (release.md §3)"
# A target whose apply owns config/egress-sources.json's ownership (#491) gets the file back as a
# fresh host-env-init.sh leaves it (root 0644), so that its own step — not the operator chown above,
# which the --from baseline needed — is what the target's S1/S2 egress probes then prove.
if grep -q 'STEP egress-sources' "$apply_script"; then
  chown 0:0 "$D/config/egress-sources.json" && chmod 644 "$D/config/egress-sources.json" ||
    fail apply "reset config/egress-sources.json to root before the apply"
  step "egress-sources reset to root 0644 — the target's apply-release.sh must hand it to uid 10001"
fi
# A published target is prefetched first, as the host does ahead of its maintenance window
# (release.md §3, legacy 137); the apply's own pull must then reuse every image.
if [ -n "$pull_flag" ] && grep -q -- '--prefetch' "$apply_script"; then
  APPLY_LOG_DIR="$LOGS" sh "$apply_script" --prefetch "$TO_TAG" </dev/null >/dev/null 2>&1
  prefetch_log=$(ls -t "$LOGS"/prefetch-"$TO_TAG"-*Z.log 2>/dev/null | head -n 1)
  prefetch_result=$(sed -n 's/^RESULT //p' "$prefetch_log" 2>/dev/null | tail -n 1)
  [ "$prefetch_result" = ok ] || fail prefetch "${prefetch_result:-no RESULT line} — see ${prefetch_log:-$LOGS}"
  step "prefetch ok $TO_TAG ($(grep -c 'verified=' "$prefetch_log") images verified)"
fi
APPLY_LOG_DIR="$LOGS" sh "$apply_script" $pull_flag "$TO_TAG" </dev/null >/dev/null 2>&1
apply_log=$(ls -t "$LOGS"/apply-"$TO_TAG"-*Z.log 2>/dev/null | head -n 1)
[ -n "$apply_log" ] || fail apply "apply-release.sh wrote no log"
grep -E '^(STEP|FAIL|RESULT)' "$apply_log" | grep -vE '^STEP (pull|backup-freshness) ' | sed 's/^/STEP apply | /'
apply_result=$(sed -n 's/^RESULT //p' "$apply_log" | tail -n 1)
if [ -n "$pull_flag" ]; then
  step "apply images $(grep -c 'present, not pulled again$' "$apply_log") of $(grep -c '^STEP pull pull-images: .* verified=' "$apply_log") reused from the prefetch, each verified again"
fi
case "$apply_result" in
  ok) step "apply ok $(git describe --tags --always HEAD)" ;;
  acceptance-failures=* | degraded=*) echo "RESULT $apply_result"; exit 1 ;;
  *) fail apply "${apply_result:-no RESULT line} — see $apply_log" ;;
esac
if [ -z "$base_checkpoints" ]; then
  step "checkpoints-upgrade none — $FROM's acceptance left no goal waiting at one"
# `held` is for a kernel that does not know the step: a newer one does.
elif kept=$(checkpoints_kept "$base_checkpoints" "$LOGS/stack.log") && [ "${kept#*held}" = "$kept" ]; then
  step "checkpoints-upgrade ok — of those $FROM left waiting: $kept"
else
  fail checkpoints-upgrade "of those $FROM left waiting, after the apply: $kept"
fi
# 10b. a system connected by hand, the way the console's launcher tells an administrator to (legacy
#      1185): the drill takes its commands and files from the target's own kernel image. The gate it
#      makes stays, a service of this host's own that no release defines, so that step 14 can say
#      whether a version switch keeps it.
local_gate=
if [ -f scripts/drill-connect-ssh.sh ]; then
  accept "connect-ssh" scripts/drill-connect-ssh.sh --disposable-host --keep ||
    fail connect-ssh "a system connected by the launcher's own list does not work — see $LOGS/connect-ssh.log"
  local_gate=$(sed -n 's/^kept: gate=\([a-z0-9-]*\),.*/\1/p' "$LOGS/connect-ssh.log")
  [ -n "$local_gate" ] || fail connect-ssh "the drill names no gate it kept — see $LOGS/connect-ssh.log"
else
  step "connect-ssh skipped — $TO_TAG predates scripts/drill-connect-ssh.sh"
fi

# 11. the console, the way an administrator reaches it: a one-off platform admin (bootstrap CLI,
# random password through stdin) logs in through caddy and mints the 5-minute llm-admin token
# (`issue_llm_admin_token`). Nothing secret is ever on a command line: the password, the session
# cookie, the token and any key go through stdin or 0600 files in a 0700 dir.
ADMIN_DIR="$WORK/console-admin"
(umask 077 && mkdir "$ADMIN_DIR") || fail console "admin working directory"
admin_pw=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
printf '%s' "$admin_pw" | docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js create-platform-admin --login staging-llm-admin >>"$LOGS/stack.log" 2>&1 ||
  fail console "create-platform-admin"
console_url="https://$(sed -n 's/^KERNEL_BIND_ADDR=//p' .env):8443"
# curl through caddy, as the browser does; -k: caddy's internal CA, same as accept_s1.sh.
# $1 method, $2 path, $3 body file or "-" (stdin), none for GET; prints the HTTP status. The
# response (it carries the session cookie and the admin token) stays in the 0700 dir, 0600.
console_call() {
  cc_body=${3:-}
  (umask 077 && curl -sk -o "$ADMIN_DIR/out" -w '%{http_code}' -X "$1" -b "$ADMIN_DIR/jar" -c "$ADMIN_DIR/jar" \
    -H 'X-Requested-With: nexttime' -H 'content-type: application/json' ${ADMIN_AUTH:+-H "@$ADMIN_DIR/auth"} \
    ${cc_body:+--data-binary "@$cc_body"} "$console_url$2")
}
code=$(printf '{"login":"staging-llm-admin","password":"%s"}' "$admin_pw" | console_call POST /api/auth/login -)
[ "$code" = 200 ] || fail console "console login HTTP $code"
# The llm-admin token lives 5 minutes; minted again after the file probe's two llm-proxy recreates.
issue_admin_token() {
  ADMIN_AUTH=
  code=$(printf '{}' | console_call POST /api/cap/issue_llm_admin_token -)
  token=$(sed -n 's/.*"token":"\([^"]*\)".*/\1/p' "$ADMIN_DIR/out")
  [ "$code" = 200 ] && [ -n "$token" ] || fail console "issue_llm_admin_token HTTP $code"
  (umask 077 && printf 'authorization: Bearer %s\n' "$token" >"$ADMIN_DIR/auth") || fail console "admin token file"
  token=
  ADMIN_AUTH=1
}
issue_admin_token
# File probe, zero tokens: the production host's other way in — config/llm-providers.yaml plus
# one key file per api_key_env under secrets/llm-provider-keys (R-24) — would otherwise be left
# to unit tests. A fake provider (upstream .invalid, nothing is ever sent) and a fake key file
# with host-env-init.sh's modes go in; llm-proxy must list the provider as source "file" with a
# key it found (credentialSource "env" = key file or env, and this name is in no env), and the
# gen-models CLI must emit it. Then the yaml and the key directory are put back as they were.
probe_id=staging-file-probe probe_key=STAGING_FILE_PROBE_KEY
cp -p "$D/config/llm-providers.yaml" "$ADMIN_DIR/llm-providers.yaml.orig" || fail file-probe "save llm-providers.yaml"
printf 'providers:\n  %s:\n    api: openai-completions\n    upstream_base_url: https://file-probe.invalid\n    api_key_env: %s\n    auth:\n      header: authorization\n      scheme: Bearer\n    models:\n      - id: file-probe-model\n' \
  "$probe_id" "$probe_key" >"$D/config/llm-providers.yaml" || fail file-probe "write llm-providers.yaml"
# host-env-init.sh made the directory (0750, group 10001); a key file is 0640, group 10001.
printf 'file-probe-not-a-key' | install -m 640 -g 10001 /dev/stdin "$D/secrets/llm-provider-keys/$probe_key" ||
  fail file-probe "key file"
docker compose up -d --no-build --force-recreate --wait llm-proxy </dev/null >>"$LOGS/stack.log" 2>&1 || fail file-probe "llm-proxy recreate"
issue_admin_token
code=$(console_call GET /api/llm-admin/providers)
probe_seen=$(tr '{' '\n' <"$ADMIN_DIR/out" | grep -c "\"id\":\"$probe_id\".*\"credentialSource\":\"env\".*\"source\":\"file\"")
probe_gen=$(docker compose run --rm --no-deps -T llm-proxy node dist/cli/gen-models.js </dev/null 2>>"$LOGS/stack.log" | grep -c "\"$probe_id\"")
step "file-probe providers HTTP $code listed-with-key=$probe_seen gen-models=$probe_gen"
cp -p "$ADMIN_DIR/llm-providers.yaml.orig" "$D/config/llm-providers.yaml" && rm -f "$D/secrets/llm-provider-keys/$probe_key" ||
  fail file-probe "restore llm-providers.yaml / key directory"
[ "$code" = 200 ] && [ "$probe_seen" -ge 1 ] && [ "$probe_gen" -ge 1 ] ||
  fail file-probe "llm-proxy did not load the yaml provider with its key file (mode/group of secrets/llm-provider-keys? details in stack.log)"
docker compose up -d --no-build --force-recreate --wait llm-proxy </dev/null >>"$LOGS/stack.log" 2>&1 || fail file-probe "llm-proxy recreate"
# 11b. the runtime image alone back to the pi the --from release shipped, and forward again, the
# way docs/runbooks/pi-upgrade.md §7 has an administrator do it: the old image's tag into
# WORKER_IMAGE_ALLOWLIST, then the console's own capabilities. A gate, and only for a target that
# changes pi while both images speak the same runtime contract (worker-supervisor refuses any
# other; there step 14's whole-release rollback is the only way back).
runtime_label() { docker image inspect --format "{{index .Config.Labels \"ai.nexttime.$2\"}}" "$1" 2>/dev/null; }
# $1 capability, $2 JSON body: the console session, without the llm-admin token of the calls above.
platform_cap() { ADMIN_AUTH=; printf '%s' "$2" | console_call POST "/api/cap/$1" -; }
cap_error() { sed -n 's/.*"code":"\([^"]*\)".*/\1/p' "$ADMIN_DIR/out"; }
# worker-supervisor has no healthcheck, so `up --wait` returns before it listens (76 ms before, once).
supervisor_answers() {
  tries=0
  until docker compose exec -T worker-supervisor node -e "fetch('http://127.0.0.1:8081/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" </dev/null >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || fail runtime-rollback "worker-supervisor did not answer /healthz after its recreate"
    sleep 1
  done
}
# Sets $active_runtime to "<image> (<where the choice comes from>)".
read_active_runtime() {
  code=$(platform_cap runtime_inventory '{}')
  active_runtime=$(sed -n 's/.*"activeImage":"\([^"]*\)","activeImageSource":"\([^"]*\)".*/\1 (\2)/p' "$ADMIN_DIR/out")
  [ "$code" = 200 ] && [ -n "$active_runtime" ] || fail runtime-rollback "runtime_inventory HTTP $code $(cap_error)"
}
from_pi=$(git show "$FROM:pi.version" 2>/dev/null | tr -d ' \r\n')
to_pi=$(git show "$TO_TAG:pi.version" 2>/dev/null | tr -d ' \r\n')
old_runtime="nexttime-ai-worker-runtime:pi-$from_pi"
old_contract=$(runtime_label "$old_runtime" runtime-contract)
new_contract=$(runtime_label nexttime-ai-worker-runtime runtime-contract)
if [ "$from_pi" = "$to_pi" ]; then
  step "runtime-rollback skipped — $FROM and $TO_TAG both ship pi $to_pi"
elif [ -n "$old_contract" ] && [ "$old_contract" != "$new_contract" ]; then
  step "runtime-rollback skipped — pi $from_pi's image has runtime contract $old_contract, $TO_TAG needs $new_contract: only the whole release goes back"
else
  # Image retention (scripts/prune-images.sh, run by the apply) must have left the old image here.
  [ "$(runtime_label "$old_runtime" pi-version)" = "$from_pi" ] ||
    fail runtime-rollback "$old_runtime is not on this host after the apply"
  read_active_runtime
  runtime_before=$active_runtime
  printf 'WORKER_IMAGE_ALLOWLIST=%s\n' "$old_runtime" >>.env
  docker compose up -d --no-build --no-deps --wait worker-supervisor </dev/null >>"$LOGS/stack.log" 2>&1 ||
    fail runtime-rollback "worker-supervisor recreate"
  supervisor_answers
  code=$(platform_cap set_active_runtime_image "{\"image\":\"$old_runtime\"}")
  [ "$code" = 200 ] || fail runtime-rollback "set_active_runtime_image HTTP $code $(cap_error)"
  step "runtime-rollback start pi $to_pi -> $from_pi, runtime image only: $runtime_before -> $old_runtime"
  # --keep leaves alice's and bob's entry containers up: which image they run is read off them.
  accept "runtime-rollback-pi-$from_pi-s1" scripts/accept_s1.sh --keep ||
    fail runtime-rollback "$TO_TAG's S1 on the pi $from_pi image — see $LOGS/runtime-rollback-pi-$from_pi-s1.log"
  # S1 put the production services back by recreating them, this one included.
  supervisor_answers
  entries=$(sed -n -e 's/^PASS bootstrap-workspace .* alice=\([^ ]*\) .*/nexttime-entry-\1/p' \
    -e 's/^PASS bootstrap-bob bob=\([^ ]*\) .*/nexttime-entry-\1/p' "$LOGS/runtime-rollback-pi-$from_pi-s1.log")
  n_entries=0
  for c in $entries; do
    ran=$(docker inspect --format '{{.State.Running}} {{index .Config.Labels "ai.nexttime.pi-version"}}' "$c" 2>/dev/null)
    [ "$ran" = "true $from_pi" ] || fail runtime-rollback "an entry container reports '$ran', not a running pi $from_pi"
    n_entries=$((n_entries + 1))
  done
  [ "$n_entries" -eq 2 ] || fail runtime-rollback "found $n_entries of S1's 2 entry containers"
  # Forward again: the setting to its previous value, and the idle entry containers stopped so
  # that their next Turn starts on it.
  code=$(platform_cap rollback_runtime_image '{}')
  [ "$code" = 200 ] || fail runtime-rollback "rollback_runtime_image HTTP $code $(cap_error)"
  read_active_runtime
  [ "$active_runtime" = "$runtime_before" ] ||
    fail runtime-rollback "the active image is '$active_runtime' after the way back, was '$runtime_before'"
  code=$(platform_cap roll_entry_containers '{}')
  [ "$code" = 200 ] || fail runtime-rollback "roll_entry_containers HTTP $code $(cap_error)"
  for c in $entries; do
    [ "$(docker inspect --format '{{.State.Running}}' "$c" 2>/dev/null)" != true ] ||
      fail runtime-rollback "an entry container still runs pi $from_pi after roll_entry_containers"
  done
  step "runtime-rollback ok $n_entries entry containers ran pi $from_pi, then were stopped; active again: $active_runtime"
fi
admin_logout() {
  # Revokes the temporary admin's user_sessions row (best effort). What remains is an admin row
  # nobody can log in as: its password existed only in this shell.
  ADMIN_AUTH=
  printf '{}' | console_call POST /api/auth/logout - >/dev/null
  admin_pw=
  rm -rf "$ADMIN_DIR"
}
[ -n "$REAL_MODEL" ] || admin_logout

# 12. optional real-model regression on the applied release (docs/runbooks/host-accept-real-model.md).
if [ -n "$REAL_MODEL" ]; then
  printf "\nLLM_DAILY_TOKEN_BUDGET=%s\n" "$BUDGET" >>"$D/secrets/kernel.env" || fail real-setup "token budget"
  docker compose up -d --no-build --force-recreate --wait kernel </dev/null >>"$LOGS/stack.log" 2>&1 || fail real-setup "kernel recreate"
  # The real provider goes in the way an administrator adds one in the console (victor
  # 2026-10-09): each provider is created and its key set at `/api/llm-admin/*`, and llm-proxy
  # itself rewrites models.json. No llm-providers.yaml, no key file, no gen-models — the yaml
  # secret is only the input format, validated by llm-proxy's own schema. A model the yaml marks
  # `vision: true` is marked so here too (C-005 AT3: accept_s2's real image scenario runs only on
  # a model marked as taking images; the shape line below says whether the one under test is).
  provider_lines=$(docker compose run --rm --no-deps -T llm-proxy node --input-type=module -e '
    const { readFileSync } = await import("node:fs");
    const { createRequire } = await import("node:module");
    const YAML = createRequire("/app/package.json")("yaml");
    const { LlmProvidersFileSchema } = await import("/app/dist/config.js");
    const file = LlmProvidersFileSchema.parse(YAML.parse(readFileSync(0, "utf8")));
    for (const [id, c] of Object.entries(file.providers)) {
      const wire = {
        id, api: c.api, upstreamBaseUrl: c.upstream_base_url, authHeader: c.auth.header,
        authScheme: c.auth.scheme ?? null, enabled: true,
        ...(c.display_name ? { displayName: c.display_name } : {}),
        models: c.models.map((m) => ({ id: m.id, displayName: m.display_name ?? null, cost: m.cost ?? null, ...(m.vision === true ? { vision: true } : {}) })),
      };
      console.log([id, c.api_key_env ?? "-", JSON.stringify(wire)].join("\t"));
    }
  ' <"$REAL_PROVIDERS" 2>>"$LOGS/stack.log") && [ -n "$provider_lines" ] ||
    fail real-setup "--real-providers does not match llm-proxy's provider schema (details in stack.log)"
  issue_admin_token
  n_providers=0
  while IFS="$(printf '\t')" read -r pid key_env wire; do
    [ -n "$pid" ] || continue
    code=$(printf '%s' "$wire" | console_call POST /api/llm-admin/providers -)
    [ "$code" = 201 ] || fail real-setup "create provider #$((n_providers + 1)): HTTP $code $(sed -n 's/.*"code":"\([^"]*\)".*/\1/p' "$ADMIN_DIR/out")"
    if [ "$key_env" != - ] && [ -s "$REAL_KEYS/$key_env" ]; then
      (umask 077 && printf '{"key":"%s"}' "$(sed 's/[\\"]/\\&/g' "$REAL_KEYS/$key_env")" >"$ADMIN_DIR/key") || fail real-setup "key body"
      code=$(console_call PUT "/api/llm-admin/providers/$pid/secret" "$ADMIN_DIR/key")
      rm -f "$ADMIN_DIR/key"
      [ "$code" = 200 ] || fail real-setup "set key of provider #$((n_providers + 1)): HTTP $code"
    fi
    n_providers=$((n_providers + 1))
  done <<EOF
$provider_lines
EOF
  rm -rf "$REAL_KEYS"
  code=$(console_call GET /api/llm-admin/providers)
  grep -q '"modelsJsonError":null' "$ADMIN_DIR/out" && ! grep -q '"modelsJsonWrittenAt":null' "$ADMIN_DIR/out" && [ "$code" = 200 ] ||
    fail real-setup "llm-proxy did not rewrite models.json after the console mutations (HTTP $code)"
  # The console's own "测试" button for the model under test: one real completion and one tool-call
  # round trip through llm-proxy to the upstream (a few tokens).
  real_provider=${REAL_MODEL%%/*}
  code=$(printf '{"model":"%s"}' "${REAL_MODEL#*/}" | console_call POST "/api/llm-admin/providers/$real_provider/test" -)
  test_result=$(sed -n 's/.*"completion":"\([a-z]*\)","toolCall":"\([a-z]*\)".*/completion=\1 tool_call=\2/p' "$ADMIN_DIR/out")
  step "real-setup console providers=$n_providers test HTTP $code ${test_result:-unparsed}"
  case "$test_result" in
    "completion=ok tool_call=ok") ;;
    *) fail real-setup "the console's provider test did not pass for the model under test: $(sed -n 's/.*"code":"\([^"]*\)".*/code=\1 /p' "$ADMIN_DIR/out")$(sed -n 's/.*"error":\("[^"]*"\|null\).*/\1/p' "$ADMIN_DIR/out" | cut -c1-200)" ;;
  esac
  admin_logout
  # The kernel's bootstrap CLI takes --entry-model as given, and pi exits at startup on a provider
  # it does not know (one named like a pi built-in would bypass llm-proxy and fail for want of a
  # key) — so check here that the model every entry agent and Worker is pinned to is in the file
  # they will mount. Booleans and counts only.
  shape=$(docker compose run --rm --no-deps -T -e REAL_MODEL="$REAL_MODEL" llm-proxy node -e '
    const m = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const want = process.env.REAL_MODEL, p = want.slice(0, want.indexOf("/")), id = want.slice(want.indexOf("/") + 1);
    const prov = (m.providers || {})[p];
    const model = prov ? (prov.models || []).find((x) => x.id === id) : undefined;
    const has = !!model;
    const images = !!model && Array.isArray(model.input) && model.input.includes("image");
    console.log(`providers=${Object.keys(m.providers || {}).length} provider_present=${!!prov} model_present=${has} model_takes_images=${images}`);
    process.exit(has ? 0 : 1);
  ' <"$D/models/models.json" 2>>"$LOGS/stack.log")
  real_model_rc=$?
  [ -n "$shape" ] || fail real-setup "could not read the generated models.json"
  step "real-setup models.json $shape"
  [ "$real_model_rc" -eq 0 ] || fail real-setup "the --real model is not in the generated models.json — pi would exit at startup (provider and model names not shown)"
  step "real-setup ok token-budget-per-workspace=$BUDGET"
  real_fail=0
  real_since=$(psql_q "select now()")
  # The skill screen. Every round is made, whatever the one before it showed: the count is the result.
  screen_options=
  case "$REAL_SCOPE" in
    thin-prompts) screen_options="--journey-templates deploy/accept-s2/skill-screen" ;;
    thin-prompts-skill) screen_options="--journey-templates deploy/accept-s2/skill-screen --skill-addendum deploy/accept-s2/skill-screen/docker-triage-addendum.md" ;;
    house-rule) screen_options="--house-rule" ;;
    house-rule-skill) screen_options="--house-rule --skill-addendum deploy/accept-s2/house-rule/docker-triage-addendum.md" ;;
  esac
  if [ -n "$screen_options" ]; then
    for round in $(seq 1 "$RUNS"); do
      # shellcheck disable=SC2086 # options and their values
      accept "real-$REAL_SCOPE-$round" scripts/accept_s2.sh --real "$REAL_MODEL" --runs 1 --journeys $screen_options || real_fail=$((real_fail + 1))
    done
  fi
  if [ "$REAL_SCOPE" = journeys ] || [ "$REAL_SCOPE" = both ]; then
    accept "real-journeys" scripts/accept_s2.sh --real "$REAL_MODEL" --runs "$RUNS" --journeys || real_fail=$((real_fail + 1))
  fi
  if [ "$REAL_SCOPE" = documents ]; then
    accept "real-documents" scripts/accept_s2.sh --real "$REAL_MODEL" --runs "$RUNS" --documents || real_fail=$((real_fail + 1))
  fi
  if [ "$REAL_SCOPE" = regression ] || [ "$REAL_SCOPE" = both ]; then
    accept "real-s2" scripts/accept_s2.sh --real "$REAL_MODEL" --runs "$RUNS" $REAL_EXTENDED || real_fail=$((real_fail + 1))
    if grep -q '^FAIL real-smoke' "$LOGS/real-s2.log"; then
      # The entry agent could not finish one Turn; accept_s3's chats would only time out the same way.
      step "real-s3 skipped — real-s2's smoke Turn failed"
      real_fail=$((real_fail + 1))
    else
      accept "real-s3" scripts/accept_s3.sh --real "$REAL_MODEL" --runs "$RUNS" || real_fail=$((real_fail + 1))
    fi
  fi
  # What the real-model phase spent, from the kernel's own llm_usage ledger (one row per proxied
  # call; the runner and its database are gone after the job), real provider only — the scripts'
  # provider-independent steps that follow on the fake provider are left out. Counts only.
  usage=$(psql_q "select count(*), coalesce(sum(input_tokens),0), coalesce(sum(output_tokens),0),
    coalesce(sum(cache_read_tokens),0), coalesce(sum(cache_write_tokens),0), coalesce(sum(cost_usd),0)
    from llm_usage where started_at >= '$real_since' and provider <> 'fake'")
  printf '%s\n' "$usage" | awk -F'|' '{ printf "STEP real-usage calls=%s input_tokens=%s output_tokens=%s cache_read_tokens=%s cache_write_tokens=%s cost_usd=%s\n", $1, $2, $3, $4, $5, $6 }'
  # How those calls ended. A scenario is judged by what it left behind, so one can read `ok` with a
  # Turn that failed because the provider turned a call down (run 51620866483: docker_restart ok,
  # turn=failed). Reported, not a gate: with a model that checks its history a run has two errors by
  # design, the calls turned down in `reask` and in `admin_tickets` before the platform asked again.
  psql_q "select coalesce(string_agg(status || '=' || n, ' ' order by status), 'none') from (
    select status, count(*) as n from llm_usage
    where started_at >= '$real_since' and provider <> 'fake' group by status) c" |
    sed 's/^/STEP real-usage-status /'
  # How much of each kind of session's input came from the prompt cache. A history that is only
  # appended to is read back from it; one that is edited is written again. Calls that were
  # not answered (an error, or refused by the budget before they were sent) are left out.
  psql_q "select s.kind, count(*), coalesce(sum(u.input_tokens),0),
      coalesce(sum(u.cache_read_tokens),0), coalesce(sum(u.cache_write_tokens),0),
      coalesce(round(100.0 * sum(coalesce(u.cache_read_tokens,0)) / nullif(sum(u.input_tokens
        + coalesce(u.cache_read_tokens,0) + coalesce(u.cache_write_tokens,0)), 0), 1)::text, '-')
    from llm_usage u join sessions s on s.workspace_id = u.workspace_id and s.id = u.session_id
    where u.started_at >= '$real_since' and u.provider <> 'fake' and u.status in ('completed', 'client_closed')
    group by 1 order by 1" |
    awk -F'|' '{ printf "STEP real-usage-cache session=%s calls=%s input_tokens=%s cache_read_tokens=%s cache_write_tokens=%s cache_read_pct=%s\n", $1, $2, $3, $4, $5, $6 }'
  # The entry agent's share, by where a call sits in its Turn (legacy 228 / 229): a Turn's first
  # call writes what the previous Turn left (and the live context when it changed); its later
  # calls should read the history and the live context from cache, leaving little fresh input.
  # A call belongs to the user's agent_turn that was running when the call started — bound at call
  # time here, not llm_usage.turn_id, which the kernel resolves when the usage batch arrives and can
  # give a Turn's last calls to the next Turn. Running from `started_at`: a Turn that waits for
  # another Chat's (legacy 1180) has none yet, and none of the calls made meanwhile are its own.
  # Calls no running Turn covers are counted as `unattributed`, so the split's coverage shows.
  # Counts only. A tag from before the column (core 0072) began a Turn the moment it was sent.
  turn_began=$(psql_q "select case when exists (select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'activities' and column_name = 'started_at')
    then 'started_at' else 'created_at' end")
  entry_calls="with calls as (
      select u.id, u.started_at, u.input_tokens, u.output_tokens, u.cache_read_tokens,
        u.cache_write_tokens, t.id as turn
      from llm_usage u
      join sessions s on s.workspace_id = u.workspace_id and s.id = u.session_id
      left join lateral (
        select a.id from activities a
        where a.workspace_id = u.workspace_id and a.kind = 'agent_turn'
          and a.started_by = s.principal_id and a.$turn_began <= u.started_at
          and (a.ended_at is null or a.ended_at >= u.started_at)
        order by a.$turn_began desc limit 1) t on true
      where u.started_at >= '$real_since' and u.provider <> 'fake' and s.kind = 'entry'),
    numbered as (
      select *, row_number() over (partition by turn order by started_at, id) as call_no from calls),
    turns as (
      select turn, row_number() over (order by min(started_at), turn) as turn_no
      from calls where turn is not null group by turn)"
  psql_q "$entry_calls
    select case when turn is null then 'unattributed' when call_no = 1 then 'first' else 'later' end,
      count(*), coalesce(sum(input_tokens),0), coalesce(sum(cache_read_tokens),0),
      coalesce(sum(cache_write_tokens),0)
    from numbered group by 1 order by 1" |
    awk -F'|' '{ printf "STEP real-usage-entry turn_call=%s calls=%s input_tokens=%s cache_read_tokens=%s cache_write_tokens=%s\n", $1, $2, $3, $4, $5 }'
  # The same calls one per line, in call order: the Turn (numbered in the order Turns started) and
  # the call of it, so fresh input left on a later call can be traced to that call instead of
  # inferred from the totals above. An unattributed call reads turn=- call=-. Counts only.
  psql_q "$entry_calls
    select coalesce(t.turn_no::text, '-'), case when n.turn is null then '-' else n.call_no::text end,
      n.input_tokens, n.cache_read_tokens, n.cache_write_tokens, n.output_tokens
    from numbered n left join turns t on t.turn = n.turn
    order by n.started_at, n.id" |
    awk -F'|' '{ printf "STEP real-usage-entry-call turn=%s call=%s input_tokens=%s cache_read_tokens=%s cache_write_tokens=%s output_tokens=%s\n", $1, $2, $3, $4, $5, $6 }'
  if [ "$real_fail" -gt 0 ]; then echo "RESULT real-model-failures=$real_fail"; exit 1; fi
fi

# 13. legacy 236: nothing a client sent as a credential reached caddy's logs. The apply's S1–S4,
#     the console calls above and (with --real) the real-model suites all went through caddy with
#     their keys and Handles; the script adds synthetic Handle-shaped probes. Counts only.
if [ -f scripts/check-caddy-log-redaction.sh ]; then
  sh scripts/check-caddy-log-redaction.sh >"$LOGS/caddy-log-redaction.log" 2>&1
  redaction_rc=$?
  sed 's/^/STEP caddy-log-redaction /' "$LOGS/caddy-log-redaction.log"
  [ "$redaction_rc" -eq 0 ] || fail caddy-log-redaction "see $LOGS/caddy-log-redaction.log"
else
  step "caddy-log-redaction skipped — $TO_TAG predates scripts/check-caddy-log-redaction.sh"
fi

# 14. rollback drill (docs/test-coverage-gaps-2026-11-06.md G8/G14): back to --from the way
#     release.md §5 says — "按 §3 把主机切到上一个已知良好的 tag", i.e. --from's own apply-release.sh,
#     prefetched first like any apply — then the recovery point. Two answers, kept apart:
#     a) code only: does --from's acceptance pass on the target's schema, with the data the seed and
#        the target's suites left? This is release.md §6's reversibility question on real tables
#        (reversibility-probe.yml asks it on an empty database). That acceptance reads only the goals
#        of its own workspace, so once it passes --from's kernel is asked for every goal the others
#        left, and one it cannot read whole is a NOTE too. Reported, never a gate: a release
#        may be irreversible on purpose, and §6 then says the database has to be restored.
#     b) code + database: restore the target apply's own pre-upgrade dump over the live database
#        (--from's scripts/restore.sh, --target-db nexttime --i-know) and run --from's S1. A gate:
#        this is the dump an operator falls back on, and the only rehearsal of restoring it.
#     Not reproduced: version-specific manual rollback steps a release's own §3 section lists
#     (draining Workers and the like) — those stay the operator's, as in drill-upgrade.sh.
if [ "$rollback_drill" -eq 1 ]; then
  rb_dump=$(ls -t "$D/backups/pre-upgrade"/nexttime-pre-"$TO_TAG"-from-*.dump 2>/dev/null | head -n 1)
  [ -n "$rb_dump" ] || fail rollback-dump "no pre-upgrade dump of the $TO_TAG apply in $D/backups/pre-upgrade"
  step "rollback-drill start $TO_TAG -> $FROM, recovery point $(basename "$rb_dump")"
  rb_checkpoints=$(checkpoints_waiting "$LOGS/stack.log") || fail rollback-code "cannot list the checkpoints $TO_TAG's acceptance left; see $LOGS/stack.log"
  rb_held=$(goals_held "$LOGS/stack.log") || fail rollback-code "cannot list the goals $TO_TAG's acceptance left paused before their first step; see $LOGS/stack.log"
  rb_readings=$(readings_waiting "$LOGS/stack.log") || fail rollback-code "cannot list the goals $TO_TAG's acceptance left with a reading still to be checked; see $LOGS/stack.log"
  rb_script="$WORK/apply-release-$FROM.sh"
  git show "$FROM:scripts/apply-release.sh" >"$rb_script" || fail rollback-code "git show $FROM:scripts/apply-release.sh"
  # Prefetched first, like any apply (release.md §3). A --from too old to prefetch, or whose
  # prefetch log this script cannot find, pulls inside the apply instead when it can.
  rb_prefetch=
  if grep -q -- '--prefetch' "$rb_script"; then
    APPLY_LOG_DIR="$LOGS" sh "$rb_script" --prefetch "$FROM" </dev/null >/dev/null 2>&1
    rb_prefetch_log=$(ls -t "$LOGS"/prefetch-"$FROM"-*Z.log 2>/dev/null | head -n 1)
    rb_prefetch=$(sed -n 's/^RESULT //p' "$rb_prefetch_log" 2>/dev/null | tail -n 1)
  fi
  if [ "$rb_prefetch" = ok ]; then
    rb_pull=--pull
    step "rollback-code prefetch ok $FROM"
  elif grep -q -- '--allow-long-pull' "$rb_script"; then
    rb_pull="--pull --allow-long-pull"
    step "rollback-code prefetch ${rb_prefetch:-not run} — $FROM's apply pulls inside the window (--allow-long-pull)"
  else
    rb_pull=--pull
    step "rollback-code prefetch ${rb_prefetch:-not run} — $FROM's apply checks for its images itself"
  fi
  # Services the target added are orphans of --from's project once its code is back: compose warns
  # about them on stderr on every command, and a step of --from's acceptance that reads stderr fails
  # on that, which the NOTE below would then report as --from's code failing on the new schema
  # (legacy 1098: v0.70.1's ops-runner-yaml after attachment-parser). Removed first, as release.md
  # tells the operator to do before rolling back such a release (§3.257). Volumes stay.
  if rb_orphans=$(rollback_orphans "$FROM" "$LOGS/stack.log"); then
    if [ -z "$rb_orphans" ]; then
      step "rollback-code orphans none — $FROM defines every service $TO_TAG does"
    # shellcheck disable=SC2086 # a list of service names on purpose
    elif docker compose --profile '*' rm -sf $rb_orphans </dev/null >>"$LOGS/stack.log" 2>&1; then
      step "rollback-code orphans removed $rb_orphans — $TO_TAG's services $FROM does not define"
    else
      step "rollback-code orphans WARNING could not remove $rb_orphans ($TO_TAG's services $FROM does not define); --from's compose will warn about them — see $LOGS/stack.log"
    fi
  else
    step "rollback-code orphans WARNING could not list the services $TO_TAG and $FROM define; any $TO_TAG adds stay behind as orphans of $FROM's project — why is in $LOGS/stack.log"
  fi
  # The target's journey scenarios adopted its docker gate's Operations for the administrator
  # (journey_docker_gate_current), and the database keeps that when only the code goes back. --from's
  # gate runs its own again, so a call to one whose definition changed would be refused until they
  # are adopted (host-gatekeepers.md §5). Its apply runs its acceptance right after its `up`, which
  # leaves an administrator no moment between the two: adopted here, before.
  if rb_gate=$({ printf 'with back (ops) as (values ($ops$'; cat "$gate_operations"; printf '$ops$::jsonb)) update gate_instances set operations = back.ops, pending_operations = null, pending_announced_at = null, updated_at = now() from back where gate_id = $id$gatekeeper-docker$id$ and operations is distinct from back.ops returning 1;'; } |
    docker compose exec -T postgres sh -c 'psql -qAtX -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' 2>>"$LOGS/stack.log"); then
    if [ -n "$rb_gate" ]; then
      step "rollback-code docker-gate $FROM's Operations adopted again — $TO_TAG's differ"
    else
      step "rollback-code docker-gate none to adopt again — $FROM's Operations are in effect"
    fi
  else
    step "rollback-code docker-gate WARNING could not adopt $FROM's Operations again: a call to one $TO_TAG changed will be refused in $FROM's acceptance (409 operation_definition_mismatch) — why is in $LOGS/stack.log"
  fi
  # The rollback apply runs --from's full acceptance, without the service-interrupting goal
  # scenarios: they answer nothing about reversibility and cost about a third of the time.
  ACCEPT_DISRUPTIVE= APPLY_LOG_DIR="$LOGS" sh "$rb_script" $rb_pull "$FROM" </dev/null >/dev/null 2>&1
  rb_log=$(ls -t "$LOGS"/apply-"$FROM"-*Z.log 2>/dev/null | head -n 1)
  [ -n "$rb_log" ] || fail rollback-code "--from's apply-release.sh wrote no log"
  grep -E '^(STEP (migrate|up|accept|checkout)|FAIL|RESULT)' "$rb_log" | sed 's/^/STEP rollback-code | /'
  rb_result=$(sed -n 's/^RESULT //p' "$rb_log" | tail -n 1)
  rb_on_from=0
  [ "$(git describe --tags --exact-match HEAD 2>/dev/null)" = "$FROM" ] && rb_on_from=1
  # Not left undone but refused, for keys the target's schema added: --from is back and passed, so
  # its kernel reads the goals as after an ok, and the line says what else was found.
  rb_refused=
  if rb_keys=$(compaction_refused "$rb_result" "$rb_log"); then
    rb_result=ok
    rb_refused="; $FROM's observation compaction refuses to run on this schema and deleted nothing — foreign keys it does not check: $rb_keys"
  fi
  case "$rb_result" in
    ok)
      if rb_goals=$(rollback_goals_read "$REPO/scripts/lib/rollback-goals-read.mjs" "$LOGS/stack.log"); then
        rb_note="rollback-code ok — $FROM's acceptance passes on $TO_TAG's schema, and its kernel reads every goal left there (code-only rollback works on this data): $rb_goals$rb_refused"
      else
        # Now, not with the logs collected at the end: the restore below starts another container.
        docker compose logs --no-color --no-log-prefix kernel >"$LOGS/rollback-unread-kernel.log" 2>&1 || true
        rb_note="rollback-code NOTE $rb_goals — $FROM's acceptance passes on $TO_TAG's schema, but its kernel was not shown to read every goal left there; a 500 has its reason in $LOGS/rollback-unread-kernel.log, the rest is in $LOGS/stack.log$rb_refused"
      fi ;;
    acceptance-failures=*)
      # Now, for the same reason: --from's own acceptance ran, and says less than the services do.
      docker compose logs --no-color kernel worker-supervisor >"$LOGS/rollback-failed-services.log" 2>&1 || true
      rb_note="rollback-code NOTE $rb_result — $FROM's acceptance fails after its code is back on $TO_TAG's schema; the kernel's and worker-supervisor's logs of it are in $LOGS/rollback-failed-services.log; read the orphans line and the failing step above before writing release.md §6 for this release as irreversible" ;;
    degraded=*)
      rb_note="rollback-code NOTE $rb_result — $FROM is back and its acceptance passed, but a non-fatal step of its apply was left undone (see $rb_log); not a reversibility finding" ;;
    *)
      # A migrate failure puts the checkout back on the target (fail_before_up, R-71): nothing to
      # restore onto. Only a failure at or after `up` leaves --from checked out.
      if [ "$rb_on_from" -eq 1 ]; then
        rb_note="rollback-code NOTE ${rb_result:-no RESULT line} — $FROM's apply failed at or after its up step; the restore below is what puts this host back"
      else
        rb_note="rollback-code FAILED ${rb_result:-no RESULT line} — the host could not be put back on $FROM's code; see $rb_log"
      fi ;;
  esac
  step "$rb_note"
  echo "$rb_note" >"$LOGS/rollback-summary.txt"
  # The gate step 10b connected: still running, and on --from's gate image like the platform's own.
  if [ -n "$local_gate" ]; then
    rb_ran=$(docker inspect --format '{{.State.Running}} {{.Image}}' "$(docker compose ps -q "$local_gate" 2>/dev/null)" 2>/dev/null)
    if [ "$rb_ran" = "true $(docker image inspect --format '{{.Id}}' nexttime-ai-gate-host 2>/dev/null)" ]; then
      rb_local="rollback-local-gate ok — the gate connected on this host is still running, on $FROM's image"
    else
      rb_local="rollback-local-gate NOTE the gate connected on this host reads '${rb_ran:-gone}' under $FROM, not running on its nexttime-ai-gate-host image — a host with a gate of its own has to bring it back by hand after such a rollback"
    fi
    step "$rb_local"
    echo "$rb_local" >>"$LOGS/rollback-summary.txt"
  fi
  # GO19a: the goals waiting for a person when the code went back. --from's kernel has advanced them
  # all through its own acceptance by now.
  if [ -z "$rb_checkpoints" ] && acceptance_left s17-waiting "${apply_log%.log}-s2.log"; then
    rb_kept="rollback-checkpoints NOTE $TO_TAG's acceptance left a goal waiting at one, and none was found: nothing was shown (checkpoints_waiting, scripts/lib/rollback-goals.sh)"
  elif [ -z "$rb_checkpoints" ]; then
    rb_kept="rollback-checkpoints none — $TO_TAG's acceptance left no goal waiting at one"
  elif rb_kept=$(checkpoints_kept "$rb_checkpoints" "$LOGS/stack.log"); then
    rb_kept="rollback-checkpoints ok — under $FROM, of those left waiting: $rb_kept"
  else
    rb_kept="rollback-checkpoints NOTE under $FROM, of those left waiting: $rb_kept — read release.md §6 for this release before calling a code-only rollback safe with goals waiting"
  fi
  step "$rb_kept"
  echo "$rb_kept" >>"$LOGS/rollback-summary.txt"
  # RS2: a goal one of whose checks did not stand as it said must not begin its work under a kernel
  # that never looks at them.
  if [ -z "$rb_held" ] && acceptance_left s18-left "${apply_log%.log}-s2.log"; then
    rb_kept="rollback-held NOTE $TO_TAG's acceptance left a goal paused before its first step, and none was found: nothing was shown (goals_held, scripts/lib/rollback-goals.sh)"
  elif [ -z "$rb_held" ]; then
    rb_kept="rollback-held none — $TO_TAG's acceptance left no goal paused before its first step"
  elif rb_kept=$(goals_kept_held "$rb_held" "$LOGS/stack.log"); then
    rb_kept="rollback-held ok — under $FROM, of those its checks had stopped before the first step: $rb_kept"
  else
    rb_kept="rollback-held NOTE under $FROM, of those its checks had stopped before the first step: $rb_kept — read release.md §6 for this release before calling a code-only rollback safe with goals paused"
  fi
  step "$rb_kept"
  echo "$rb_kept" >>"$LOGS/rollback-summary.txt"
  # OC-1: a step whose Worker's reading was not held to what the platform sees must not count as done
  # under a kernel that does not make that check, nor leave its goal running with nothing to wake it.
  if [ -z "$rb_readings" ] && acceptance_left s19-left "${apply_log%.log}-s2.log"; then
    rb_kept="rollback-readings NOTE $TO_TAG's acceptance left a goal with a reading still to be checked, and none was found before the switch: nothing was shown (readings_waiting, scripts/lib/rollback-goals.sh)"
  elif [ -z "$rb_readings" ]; then
    rb_kept="rollback-readings none — $TO_TAG's acceptance left no goal with a reading still to be checked"
  elif rb_kept=$(readings_kept "$rb_readings" "$LOGS/stack.log"); then
    rb_kept="rollback-readings ok — under $FROM, of those with a reading still to be checked: $rb_kept"
  else
    rb_kept="rollback-readings NOTE under $FROM, of those with a reading still to be checked: $rb_kept — read release.md §6 for this release before calling a code-only rollback safe with such goals"
  fi
  step "$rb_kept"
  echo "$rb_kept" >>"$LOGS/rollback-summary.txt"
  [ "$rb_on_from" -eq 1 ] || fail rollback-code "checkout is not on $FROM after the rollback apply ($rb_note)"
  rb_restore_fail() {
    echo "FAIL rollback-restore — $1"
    echo "rollback-restore FAILED — $1" >>"$LOGS/rollback-summary.txt"
    echo "RESULT rollback-restore-failed"
    exit 1
  }
  sh scripts/restore.sh --db "$rb_dump" --target-db nexttime --i-know >"$LOGS/rollback-restore.log" 2>&1 </dev/null
  rb_restore_rc=$?
  grep -E '^(PASS|FAIL|STEP|restore)' "$LOGS/rollback-restore.log" | tail -n 12 | sed 's/^/STEP rollback-restore | /'
  if [ "$rb_restore_rc" -ne 0 ]; then
    rb_restore_fail "$FROM's scripts/restore.sh exit=$rb_restore_rc; see $LOGS/rollback-restore.log"
  fi
  docker compose up -d --no-build --wait kernel </dev/null >>"$LOGS/stack.log" 2>&1 ||
    rb_restore_fail "the stack did not come back healthy after the restore; see $LOGS/stack.log"
  if ! accept "rollback-$FROM-s1" scripts/accept_s1.sh; then
    rb_restore_fail "$FROM's S1 fails on the restored pre-upgrade database; see $LOGS/rollback-$FROM-s1.log"
  fi
  step "rollback-drill done — $FROM running on its own restored database"
  echo "rollback-restore ok — $FROM's S1 passes on the restored pre-upgrade database" >>"$LOGS/rollback-summary.txt"
fi

step done
echo "RESULT ok"
